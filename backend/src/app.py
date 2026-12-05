import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import time
from datetime import date, datetime, timedelta, timezone

import boto3
from argon2 import PasswordHasher, Type
from argon2.exceptions import InvalidHashError, VerificationError, VerifyMismatchError
from boto3.dynamodb.conditions import Key
from botocore.exceptions import ClientError


TABLE_NAME = os.environ["TICKETS_TABLE"]
CUSTOMER_REGISTRY_TABLE_NAME = os.environ["CUSTOMER_REGISTRY_TABLE"]
SES_FROM_EMAIL = os.environ["SES_FROM_EMAIL"]
ADMIN_EMAIL = os.environ.get("ADMIN_EMAIL", "").strip().lower()
ADMIN_EMAILS = {
    value.strip().lower()
    for value in os.environ.get("ADMIN_EMAILS", ADMIN_EMAIL).split(",")
    if value.strip()
}
OTP_PEPPER = os.environ["OTP_PEPPER"].encode("utf-8")
OTP_TTL_SECONDS = 600
SESSION_TTL_SECONDS = 8 * 60 * 60
OTP_MAX_ATTEMPTS = 5

dynamodb = boto3.resource("dynamodb")
table = dynamodb.Table(TABLE_NAME)
customer_registry = dynamodb.Table(CUSTOMER_REGISTRY_TABLE_NAME)
ses = boto3.client("ses")
password_hasher = PasswordHasher(time_cost=2, memory_cost=19456, parallelism=1, hash_len=32, salt_len=16, type=Type.ID)
dummy_password_hash = password_hasher.hash(secrets.token_urlsafe(32))

EMAIL_RE = re.compile(r"^[^\s@]+@[^\s@]+\.[^\s@]+$")
OTP_RE = re.compile(r"^\d{6}$")
ALLOWED_STATUSES = {"Open", "In Progress", "Waiting on Customer", "Resolved"}
ALLOWED_TICKET_CATEGORIES = {"Add-on", "Cloud", "Customization", "GST", "Accounting", "Inventory", "Payroll"}


class HttpError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status
        self.message = message


def now_epoch():
    return int(time.time())


def now_iso():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def response(status, body=None):
    return {
        "statusCode": status,
        "headers": {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
        },
        "body": "" if body is None else json.dumps(body, separators=(",", ":"), ensure_ascii=False),
    }


def parse_body(event):
    raw = event.get("body") or ""
    if event.get("isBase64Encoded"):
        raw = base64.b64decode(raw).decode("utf-8")
    if len(raw) > 50000:
        raise HttpError(413, "Request is too large.")
    try:
        result = json.loads(raw) if raw else {}
    except (json.JSONDecodeError, UnicodeDecodeError):
        raise HttpError(400, "Request body must be valid JSON.")
    if not isinstance(result, dict):
        raise HttpError(400, "Request body must be a JSON object.")
    return result


def clean(value, max_length):
    return value.strip()[:max_length] if isinstance(value, str) else ""


def html_escape(value):
    return (
        str(value or "")
        .replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
        .replace("'", "&#39;")
    )


def normalize_email(value):
    return clean(value, 254).casefold()


def normalize_serial(value):
    return re.sub(r"[^A-Za-z0-9]", "", clean(value, 100)).upper()


def get_customer_record(serial_key):
    if not serial_key:
        return None
    return customer_registry.get_item(Key={"serialKey": serial_key}, ConsistentRead=True).get("Item")


def customer_is_active(customer):
    if not customer or customer.get("status") != "active":
        return False
    expires_on = clean(customer.get("expiresOn"), 10)
    if not expires_on:
        return True
    try:
        return date.fromisoformat(expires_on) >= datetime.now(timezone.utc).date()
    except ValueError:
        return False


def customer_service_expired(customer):
    expires_on = clean((customer or {}).get("expiresOn"), 10)
    if not expires_on:
        return False
    try:
        return date.fromisoformat(expires_on) < datetime.now(timezone.utc).date()
    except ValueError:
        return False


def assert_ticket_service_active(serial, user=None):
    if user and user.get("role") == "admin":
        return
    serial_keys = []
    serial_key = normalize_serial(serial)
    if serial_key:
        serial_keys.append(serial_key)
    linked_key = clean((user or {}).get("tallySerialKey"), 100)
    if linked_key:
        serial_keys.append(linked_key)
    for key in dict.fromkeys(serial_keys):
        customer = get_customer_record(key)
        if not customer:
            continue
        if customer_is_active(customer):
            continue
        if customer_service_expired(customer):
            raise HttpError(
                403,
                "Ticket can't be created. Your service has expired. Please contact TiSaKa support.",
            )
        raise HttpError(
            403,
            "Ticket can't be created. This firm's service is not active. Please contact TiSaKa support.",
        )


def client_ip(event):
    return clean(
        (event.get("requestContext") or {}).get("http", {}).get("sourceIp", "unknown"),
        64,
    )


def hash_key(value):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def challenge_digest(email, purpose, code):
    message = f"{purpose}:{email}:{code}".encode("utf-8")
    return hmac.new(OTP_PEPPER, message, hashlib.sha256).hexdigest()


def send_email(to_address, subject, text, html=None):
    message = {"Body": {"Text": {"Charset": "UTF-8", "Data": text}}}
    if html:
        message["Body"]["Html"] = {"Charset": "UTF-8", "Data": html}
    ses.send_email(
        Source=SES_FROM_EMAIL,
        Destination={"ToAddresses": [to_address]},
        Message={
            "Subject": {"Charset": "UTF-8", "Data": subject[:100]},
            **message,
        },
    )


def rate_limit(scope, identifier, bucket_seconds, max_hits):
    current = now_epoch()
    bucket = current // bucket_seconds
    key = hash_key(identifier)
    try:
        table.update_item(
            Key={"PK": f"RATE#{scope}#{key}", "SK": f"BUCKET#{bucket}"},
            UpdateExpression="SET #ttl = :ttl ADD #count :one",
            ConditionExpression="attribute_not_exists(#count) OR #count < :limit",
            ExpressionAttributeNames={"#ttl": "ttl", "#count": "count"},
            ExpressionAttributeValues={
                ":ttl": current + bucket_seconds * 2,
                ":one": 1,
                ":limit": max_hits,
            },
        )
    except ClientError as error:
        if error.response.get("Error", {}).get("Code") == "ConditionalCheckFailedException":
            raise HttpError(429, "Please wait before trying again.")
        raise


def limit_auth(event, email, action):
    ip = client_ip(event)
    # Limits are shared across auth actions so changing endpoint names can't bypass them.
    rate_limit("EMAIL", f"{action}:{email}", 3600, 5)
    rate_limit("IP", f"{action}:{ip}", 3600, 20)


def validate_email(email):
    if not EMAIL_RE.fullmatch(email):
        raise HttpError(400, "Enter a valid email address.")


def validate_password(password):
    if not isinstance(password, str) or len(password) < 12 or len(password) > 1024:
        raise HttpError(400, "Use a password between 12 and 1024 characters.")
    if len(password.encode("utf-8")) > 4096:
        raise HttpError(400, "Password is too long.")


def user_key(email):
    return {"PK": f"USER#{email}", "SK": "PROFILE"}


def safe_profile(user):
    profile = {
        "email": user["email"],
        "name": user.get("name", ""),
        "role": user.get("role", "customer"),
        "createdAt": user.get("createdAt", ""),
    }
    if user.get("firmName"):
        profile["firmName"] = user["firmName"]
    if user.get("tallySerialKey"):
        profile["tallySerialKey"] = user["tallySerialKey"]
    if user.get("serviceCategories"):
        profile["serviceCategories"] = user["serviceCategories"]
    return profile


def get_user_record(email):
    result = table.get_item(Key=user_key(email), ConsistentRead=True)
    return result.get("Item")


def create_otp(email, purpose, extra=None):
    code = f"{secrets.randbelow(1_000_000):06d}"
    current = now_epoch()
    item = {
        "PK": f"AUTH#{email}",
        "SK": f"OTP#{purpose}",
        "purpose": purpose,
        "codeDigest": challenge_digest(email, purpose, code),
        "attempts": 0,
        "expiresAt": current + OTP_TTL_SECONDS,
        "ttl": current + OTP_TTL_SECONDS * 2,
    }
    if extra:
        item.update(extra)
    table.put_item(Item=item)
    return code


def deliver_otp(email, code, purpose):
    if purpose == "SIGNUP":
        subject = "Verify your TISAKA account"
        intro = "Use this six-digit code to verify your email and create your TISAKA support account."
    else:
        subject = "Reset your TISAKA password"
        intro = "Use this six-digit code to reset your TISAKA support password."
    text = f"{intro}\\n\\n{code}\\n\\nThis code expires in 10 minutes and can only be used once. If you did not request it, you can ignore this email."
    html = (
        "<div style='font-family:Arial,sans-serif;color:#173b5a'>"
        f"<p>{intro}</p><p style='font-size:28px;font-weight:bold;letter-spacing:8px'>{code}</p>"
        "<p>This code expires in 10 minutes and can only be used once. If you did not request it, ignore this email.</p>"
        "</div>"
    )
    send_email(email, subject, text, html)


def signup_start(event, body):
    email = normalize_email(body.get("email"))
    name = clean(body.get("name"), 120)
    password = body.get("password")
    serial_key = normalize_serial(body.get("tallySerial"))
    validate_email(email)
    validate_password(password)
    if not name:
        raise HttpError(400, "Enter your name.")
    if len(serial_key) < 4:
        raise HttpError(400, "Enter a valid Tally serial number.")
    customer = get_customer_record(serial_key)
    if not customer_is_active(customer):
        raise HttpError(400, "This serial number is not registered or has expired. Contact TiSaKa support to onboard your firm.")
    limit_auth(event, email, "SIGNUP")
    password_hash = password_hasher.hash(password)
    # Keep the response generic to avoid exposing registered addresses.
    if get_user_record(email):
        return response(202, {"message": "If this email can be registered, a code has been sent."})
    code = create_otp(email, "SIGNUP", {"name": name, "passwordHash": password_hash, "tallySerialKey": serial_key})
    try:
        deliver_otp(email, code, "SIGNUP")
    except ClientError as error:
        error_code = error.response.get("Error", {}).get("Code", "Unknown")
        error_detail = error.response.get("Error", {}).get("Message", "")
        denied_resource = re.search(r"resource '([^']+)'", error_detail)
        denied_resource_arn = denied_resource.group(1) if denied_resource else ""
        sender_identity_match = denied_resource_arn.endswith(f":identity/{SES_FROM_EMAIL}")
        recipient_identity_match = denied_resource_arn.endswith(f":identity/{email}")
        denied_region = denied_resource_arn.split(":")[3] if denied_resource_arn.startswith("arn:") else "unknown"
        error_detail = re.sub(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}", "[email]", error_detail)[:500]
        print(json.dumps({
            "event": "signup_email_delivery_failed",
            "errorCode": error_code,
            "awsRegion": ses.meta.region_name,
            "deniedResourceRegion": denied_region,
            "matchesConfiguredSenderIdentity": sender_identity_match,
            "matchesSignupRecipientIdentity": recipient_identity_match,
            "requestId": error.response.get("ResponseMetadata", {}).get("RequestId"),
            "detail": error_detail,
        }))
        table.delete_item(Key={"PK": f"AUTH#{email}", "SK": "OTP#SIGNUP"})
        raise HttpError(503, "Email delivery is temporarily unavailable. Please try again later.")
    except Exception as error:
        print(f"Signup email delivery failed: {type(error).__name__}")
        table.delete_item(Key={"PK": f"AUTH#{email}", "SK": "OTP#SIGNUP"})
        raise HttpError(503, "Email delivery is temporarily unavailable. Please try again later.")
    return response(202, {"message": "If this email can be registered, a code has been sent."})


def consume_failed_attempt(email, purpose):
    current = now_epoch()
    try:
        table.update_item(
            Key={"PK": f"AUTH#{email}", "SK": f"OTP#{purpose}"},
            UpdateExpression="SET attempts = attempts + :one",
            ConditionExpression="expiresAt > :now AND attempts < :max",
            ExpressionAttributeValues={":one": 1, ":now": current, ":max": OTP_MAX_ATTEMPTS},
        )
    except ClientError as error:
        if error.response.get("Error", {}).get("Code") not in {"ConditionalCheckFailedException", "ResourceNotFoundException"}:
            raise


def find_valid_challenge(email, purpose, code):
    if not OTP_RE.fullmatch(code):
        raise HttpError(400, "That code is invalid or expired.")
    result = table.get_item(
        Key={"PK": f"AUTH#{email}", "SK": f"OTP#{purpose}"},
        ConsistentRead=True,
    )
    item = result.get("Item")
    current = now_epoch()
    if not item or item.get("expiresAt", 0) <= current or item.get("attempts", 0) >= OTP_MAX_ATTEMPTS:
        raise HttpError(400, "That code is invalid or expired.")
    candidate = challenge_digest(email, purpose, code)
    if not hmac.compare_digest(candidate, item.get("codeDigest", "")):
        consume_failed_attempt(email, purpose)
        raise HttpError(400, "That code is invalid or expired.")
    return item


def create_session(user):
    token = secrets.token_urlsafe(32)
    digest = hash_key(token)
    current = now_epoch()
    expires = current + SESSION_TTL_SECONDS
    table.put_item(
        Item={
            "PK": f"SESSION#{digest}",
            "SK": "META",
            "email": user["email"],
            "authVersion": int(user.get("authVersion", 1)),
            "expiresAt": expires,
            "ttl": expires,
        }
    )
    return token


def verify_challenge_delete(email, purpose, item):
    try:
        table.delete_item(
            Key={"PK": f"AUTH#{email}", "SK": f"OTP#{purpose}"},
            ConditionExpression="codeDigest = :digest AND expiresAt > :now AND attempts < :max",
            ExpressionAttributeValues={
                ":digest": item["codeDigest"],
                ":now": now_epoch(),
                ":max": OTP_MAX_ATTEMPTS,
            },
        )
    except ClientError:
        raise HttpError(400, "That code is invalid or expired.")


def signup_verify(event, body):
    email = normalize_email(body.get("email"))
    code = clean(body.get("code"), 6)
    validate_email(email)
    limit_auth(event, email, "SIGNUP_VERIFY")
    challenge = find_valid_challenge(email, "SIGNUP", code)
    customer = get_customer_record(challenge.get("tallySerialKey", ""))
    if not customer_is_active(customer):
        raise HttpError(400, "This serial number is no longer registered or has expired. Contact TiSaKa support.")
    if get_user_record(email):
        raise HttpError(409, "An account with this email already exists. Please sign in.")
    role = "admin" if email in ADMIN_EMAILS else "customer"
    current = now_iso()
    user = {
        "PK": f"USER#{email}",
        "SK": "PROFILE",
        "email": email,
        "name": clean(challenge.get("name"), 120) or email.split("@")[0],
        "passwordHash": challenge["passwordHash"],
        "role": role,
        "tallySerialKey": str(customer["serialKey"]),
        "firmName": clean(customer.get("firmName"), 180) or "Customer firm",
        "serviceCategories": _plain_string_list(customer.get("serviceCategories")),
        "authVersion": 1,
        "createdAt": current,
        "updatedAt": current,
    }
    try:
        table.put_item(Item=user, ConditionExpression="attribute_not_exists(PK)")
    except ClientError as error:
        code_name = error.response.get("Error", {}).get("Code", "")
        if code_name == "ConditionalCheckFailedException":
            raise HttpError(409, "An account with this email already exists. Please sign in.")
        print(json.dumps({
            "event": "signup_user_put_failed",
            "errorCode": code_name,
            "errorMessage": error.response.get("Error", {}).get("Message", "")[:300],
        }))
        raise
    try:
        table.delete_item(
            Key={"PK": f"AUTH#{email}", "SK": "OTP#SIGNUP"},
            ConditionExpression="codeDigest = :digest AND expiresAt > :now AND attempts < :max",
            ExpressionAttributeValues={
                ":digest": challenge["codeDigest"],
                ":now": now_epoch(),
                ":max": OTP_MAX_ATTEMPTS,
            },
        )
    except ClientError as error:
        print(json.dumps({
            "event": "signup_otp_delete_failed",
            "errorCode": error.response.get("Error", {}).get("Code", ""),
            "errorMessage": error.response.get("Error", {}).get("Message", "")[:300],
        }))
        # User profile is already created; continue so verification still succeeds.
    token = create_session(user)
    return response(201, {"token": token, "user": safe_profile(user)})


def login(event, body):
    email = normalize_email(body.get("email"))
    password = body.get("password")
    validate_email(email)
    if not isinstance(password, str) or not password:
        raise HttpError(400, "Enter your email and password.")
    limit_auth(event, email, "LOGIN")
    user = get_user_record(email)
    stored_hash = user.get("passwordHash") if user else dummy_password_hash
    valid = False
    try:
        valid = password_hasher.verify(stored_hash, password)
    except (VerifyMismatchError, VerificationError, InvalidHashError):
        valid = False
    if not user or not valid:
        raise HttpError(401, "Email or password is incorrect.")
    token = create_session(user)
    return response(200, {"token": token, "user": safe_profile(user)})


def reset_start(event, body):
    email = normalize_email(body.get("email"))
    validate_email(email)
    limit_auth(event, email, "RESET")
    user = get_user_record(email)
    if user:
        code = create_otp(email, "RESET")
        try:
            deliver_otp(email, code, "RESET")
        except Exception:
            table.delete_item(Key={"PK": f"AUTH#{email}", "SK": "OTP#RESET"})
            raise HttpError(503, "Email delivery is temporarily unavailable. Please try again later.")
    return response(202, {"message": "If the account exists, a reset code has been sent."})


def reset_verify(event, body):
    email = normalize_email(body.get("email"))
    code = clean(body.get("code"), 6)
    password = body.get("newPassword")
    validate_email(email)
    validate_password(password)
    limit_auth(event, email, "RESET_VERIFY")
    challenge = find_valid_challenge(email, "RESET", code)
    user = get_user_record(email)
    if not user:
        raise HttpError(400, "That code is invalid or expired.")
    password_hash = password_hasher.hash(password)
    try:
        table.meta.client.transact_write_items(
            TransactItems=[
                {
                    "Update": {
                        "TableName": TABLE_NAME,
                        "Key": _ddb_item(user_key(email)),
                        "UpdateExpression": "SET passwordHash = :hash, updatedAt = :now ADD authVersion :one",
                        "ConditionExpression": "attribute_exists(PK)",
                        "ExpressionAttributeValues": _ddb_item({":hash": password_hash, ":now": now_iso(), ":one": 1}),
                    }
                },
                {
                    "Delete": {
                        "TableName": TABLE_NAME,
                        "Key": _ddb_item({"PK": f"AUTH#{email}", "SK": "OTP#RESET"}),
                        "ConditionExpression": "codeDigest = :digest AND expiresAt > :now AND attempts < :max",
                        "ExpressionAttributeValues": _ddb_item(
                            {":digest": challenge["codeDigest"], ":now": now_epoch(), ":max": OTP_MAX_ATTEMPTS}
                        ),
                    }
                },
            ]
        )
    except ClientError as error:
        if error.response.get("Error", {}).get("Code") == "TransactionCanceledException":
            raise HttpError(400, "That code is invalid or expired.")
        raise
    return response(200, {"message": "Password reset. Please sign in with your new password."})


def _ddb_item(value):
    from boto3.dynamodb.types import TypeSerializer
    from decimal import Decimal

    serializer = TypeSerializer()

    def normalize(item):
        if isinstance(item, float):
            return Decimal(str(item))
        if isinstance(item, dict):
            return {key: normalize(val) for key, val in item.items() if val != ""}
        if isinstance(item, list):
            return [normalize(val) for val in item]
        return item

    return {key: serializer.serialize(normalize(item)) for key, item in value.items() if item != ""}


def _plain_string_list(value):
    if not isinstance(value, list):
        return []
    return [str(item) for item in value if str(item).strip()]


def get_user(event, required=True):
    headers = event.get("headers") or {}
    authorization = headers.get("authorization") or headers.get("Authorization") or ""
    if not authorization.startswith("Bearer "):
        if required:
            raise HttpError(401, "Sign in is required.")
        return None
    token = authorization[7:].strip()
    if len(token) < 32:
        raise HttpError(401, "Your session has expired. Please sign in again.")
    session = table.get_item(
        Key={"PK": f"SESSION#{hash_key(token)}", "SK": "META"},
        ConsistentRead=True,
    ).get("Item")
    if not session or session.get("expiresAt", 0) <= now_epoch():
        raise HttpError(401, "Your session has expired. Please sign in again.")
    user = get_user_record(session["email"])
    if not user or int(user.get("authVersion", 1)) != int(session.get("authVersion", 1)):
        raise HttpError(401, "Your session has expired. Please sign in again.")
    return user


def issue_ticket_id():
    year = datetime.now(timezone.utc).year
    result = table.update_item(
        Key={"PK": f"COUNTER#TICKETS#{year}", "SK": "META"},
        UpdateExpression="ADD #count :one SET updatedAt = :now",
        ExpressionAttributeNames={"#count": "count"},
        ExpressionAttributeValues={":one": 1, ":now": now_iso()},
        ReturnValues="UPDATED_NEW",
    )
    sequence = int(result["Attributes"]["count"])
    return f"TSK-{sequence}-{year}"


def ticket_email_text(ticket, intro):
    lines = [
        intro,
        "",
        f"Ticket number: {ticket['id']}",
        f"Subject: {ticket['subject']}",
        f"Category: {ticket['category']}",
        f"Status: {ticket['status']}",
        f"Customer: {ticket['name']}",
        f"Email: {ticket['email']}",
        f"Phone: {ticket['phone']}",
        f"Serial number: {ticket['serial']}",
    ]
    if ticket.get("firmName"):
        lines.insert(6, f"Firm: {ticket['firmName']}")
    if ticket.get("callback"):
        lines.append(f"Preferred callback: {ticket['callback']}")
    lines.extend(["", "Request details:", ticket["description"], "", "— TiSaKa Support"])
    return "\n".join(lines)


def ticket_email_html(ticket, intro, heading):
    firm_row = (
        f"<tr><td style='padding:6px 0;color:#718698'>Firm</td><td style='padding:6px 0;color:#173b5a'>{html_escape(ticket['firmName'])}</td></tr>"
        if ticket.get("firmName")
        else ""
    )
    callback_row = (
        f"<tr><td style='padding:6px 0;color:#718698'>Preferred callback</td><td style='padding:6px 0;color:#173b5a'>{html_escape(ticket['callback'])}</td></tr>"
        if ticket.get("callback")
        else ""
    )
    description = html_escape(ticket["description"]).replace("\n", "<br>")
    return f"""<!DOCTYPE html>
<html><body style="margin:0;padding:0;background:#f5f8fa;font-family:Arial,sans-serif;color:#173b5a">
  <div style="max-width:560px;margin:24px auto;background:#ffffff;border:1px solid #e7edf2;border-radius:12px;overflow:hidden">
    <div style="background:#153b5b;color:#fff;padding:18px 22px">
      <div style="font-size:12px;letter-spacing:.16em;opacity:.8">TISAKA SUPPORT</div>
      <h1 style="margin:8px 0 0;font-size:20px">{html_escape(heading)}</h1>
    </div>
    <div style="padding:22px">
      <p style="margin:0 0 16px;line-height:1.5">{html_escape(intro)}</p>
      <div style="background:#f3f7fa;border-radius:8px;padding:14px 16px;margin-bottom:16px">
        <div style="font-size:11px;letter-spacing:.12em;color:#718698;font-weight:700">TICKET NUMBER</div>
        <div style="font-size:22px;font-weight:700;margin-top:4px;letter-spacing:.04em">{html_escape(ticket['id'])}</div>
      </div>
      <table style="width:100%;border-collapse:collapse;font-size:13px">
        <tr><td style="padding:6px 0;color:#718698;width:140px">Subject</td><td style="padding:6px 0;color:#173b5a">{html_escape(ticket['subject'])}</td></tr>
        <tr><td style="padding:6px 0;color:#718698">Category</td><td style="padding:6px 0;color:#173b5a">{html_escape(ticket['category'])}</td></tr>
        <tr><td style="padding:6px 0;color:#718698">Status</td><td style="padding:6px 0;color:#173b5a">{html_escape(ticket['status'])}</td></tr>
        <tr><td style="padding:6px 0;color:#718698">Customer</td><td style="padding:6px 0;color:#173b5a">{html_escape(ticket['name'])}</td></tr>
        {firm_row}
        <tr><td style="padding:6px 0;color:#718698">Email</td><td style="padding:6px 0;color:#173b5a">{html_escape(ticket['email'])}</td></tr>
        <tr><td style="padding:6px 0;color:#718698">Phone</td><td style="padding:6px 0;color:#173b5a">{html_escape(ticket['phone'])}</td></tr>
        <tr><td style="padding:6px 0;color:#718698">Serial number</td><td style="padding:6px 0;color:#173b5a">{html_escape(ticket['serial'])}</td></tr>
        {callback_row}
      </table>
      <div style="margin-top:18px;padding-top:14px;border-top:1px solid #e7edf2">
        <div style="font-size:11px;letter-spacing:.12em;color:#718698;font-weight:700;margin-bottom:8px">REQUEST DETAILS</div>
        <p style="margin:0;line-height:1.6;color:#314d63">{description}</p>
      </div>
    </div>
  </div>
</body></html>"""


def notify_admin(ticket, message_prefix="A new support ticket was created.", extra_lines=None, heading="New support ticket"):
    if not ADMIN_EMAIL:
        return
    intro = f"{message_prefix} {ticket['id']}"
    text = ticket_email_text(ticket, intro)
    if extra_lines:
        text = f"{text}\n\n" + "\n".join(extra_lines)
    html = ticket_email_html(ticket, intro, heading)
    if extra_lines:
        note = html_escape("\n".join(extra_lines)).replace("\n", "<br>")
        comment_block = (
            "<div style='margin:0 22px 22px;padding-top:14px;border-top:1px solid #e7edf2'>"
            "<div style='font-size:11px;letter-spacing:.12em;color:#718698;font-weight:700;margin-bottom:8px'>LATEST COMMENT</div>"
            f"<p style='margin:0;line-height:1.6;color:#314d63'>{note}</p></div>"
        )
        html = html.replace("</body></html>", f"{comment_block}</body></html>")
    send_email(
        ADMIN_EMAIL,
        f"TISAKA ticket {ticket['id']}: {ticket['subject']}",
        text,
        html,
    )


def notify_customer_ticket_created(ticket):
    intro = "Thank you for contacting TiSaKa Support. Your ticket has been created and our team will follow up soon."
    send_email(
        ticket["email"],
        f"Your TiSaKa ticket {ticket['id']} has been created",
        ticket_email_text(ticket, intro),
        ticket_email_html(ticket, intro, "Ticket confirmation"),
    )


def notify_customer_reply(ticket, message, author_name):
    if not ticket.get("notifyCustomer", True):
        return
    text = (
        f"TiSaKa Support replied to your ticket {ticket['id']}.\n\n"
        f"Subject: {ticket['subject']}\n"
        f"From: {author_name}\n\n"
        f"{message}\n\n"
        "Sign in to the TiSaKa support portal to view the full conversation and reply."
    )
    html = (
        "<div style='font-family:Arial,sans-serif;color:#173b5a'>"
        f"<p>TiSaKa Support replied to your ticket <strong>{html_escape(ticket['id'])}</strong>.</p>"
        f"<p><strong>Subject:</strong> {html_escape(ticket['subject'])}</p>"
        f"<div style='background:#f3f7fa;border-radius:8px;padding:14px;margin:16px 0;line-height:1.6'>{html_escape(message).replace(chr(10), '<br>')}</div>"
        "<p>Sign in to the TiSaKa support portal to continue the conversation.</p>"
        "</div>"
    )
    send_email(ticket["email"], f"Update on TiSaKa ticket {ticket['id']}", text, html)


def notify_status_change(ticket, old_status, new_status):
    if not new_status or old_status == new_status:
        return
    intro = f"Ticket {ticket['id']} status changed from {old_status or 'Unknown'} to {new_status}."
    extra = [f"Previous status: {old_status or 'Unknown'}", f"New status: {new_status}"]
    if ticket.get("assignee"):
        extra.append(f"Assignee: {ticket['assignee']}")
    try:
        notify_admin(ticket, intro, extra_lines=extra, heading="Ticket status updated")
    except Exception as error:
        print(json.dumps({"event": "admin_status_email_failed", "ticketId": ticket.get("id"), "errorType": type(error).__name__}))
    if ticket.get("notifyCustomer", True) and ticket.get("email"):
        text = (
            f"Your TiSaKa ticket {ticket['id']} was updated.\n\n"
            f"Subject: {ticket['subject']}\n"
            f"Status: {old_status or 'Unknown'} → {new_status}\n\n"
            "Sign in to the TiSaKa support portal to view the latest details."
        )
        html = (
            "<div style='font-family:Arial,sans-serif;color:#173b5a'>"
            f"<p>Your ticket <strong>{html_escape(ticket['id'])}</strong> status was updated.</p>"
            f"<p><strong>Subject:</strong> {html_escape(ticket['subject'])}</p>"
            f"<p><strong>Status:</strong> {html_escape(old_status or 'Unknown')} → <strong>{html_escape(new_status)}</strong></p>"
            "<p>Sign in to the TiSaKa support portal for the full conversation.</p>"
            "</div>"
        )
        try:
            send_email(ticket["email"], f"TiSaKa ticket {ticket['id']} status: {new_status}", text, html)
        except Exception as error:
            print(json.dumps({"event": "customer_status_email_failed", "ticketId": ticket.get("id"), "errorType": type(error).__name__}))


def firm_users_for_serial(serial_key):
    users = []
    scan_kwargs = {
        "FilterExpression": "SK = :profile AND tallySerialKey = :serial",
        "ExpressionAttributeValues": {":profile": "PROFILE", ":serial": serial_key},
        "ProjectionExpression": "email, #name, tallySerialKey",
        "ExpressionAttributeNames": {"#name": "name"},
    }
    while True:
        page = table.scan(**scan_kwargs)
        users.extend(page.get("Items", []))
        last_key = page.get("LastEvaluatedKey")
        if not last_key:
            break
        scan_kwargs["ExclusiveStartKey"] = last_key
    return users


def run_expiry_reminders():
    target = (datetime.now(timezone.utc).date() + timedelta(days=10)).isoformat()
    reminded = []
    scan_kwargs = {
        "FilterExpression": "expiresOn = :target AND #status = :active",
        "ExpressionAttributeNames": {"#status": "status"},
        "ExpressionAttributeValues": {":target": target, ":active": "active"},
    }
    while True:
        page = customer_registry.scan(**scan_kwargs)
        for firm in page.get("Items", []):
            if firm.get("expiryReminderFor") == target:
                continue
            firm_name = firm.get("firmName", "Customer firm")
            serial = firm.get("serialNumber") or firm.get("serialKey", "")
            expires_on = firm.get("expiresOn", target)
            admin_text = (
                f"Customer service expiry reminder\n\n"
                f"Firm: {firm_name}\n"
                f"Serial: {serial}\n"
                f"Expires on: {expires_on}\n"
                f"This service expires in 10 days."
            )
            admin_html = (
                "<div style='font-family:Arial,sans-serif;color:#173b5a'>"
                "<h2 style='margin:0 0 12px'>Service expiry in 10 days</h2>"
                f"<p><strong>Firm:</strong> {html_escape(firm_name)}</p>"
                f"<p><strong>Serial:</strong> {html_escape(serial)}</p>"
                f"<p><strong>Expires on:</strong> {html_escape(expires_on)}</p>"
                "</div>"
            )
            try:
                if ADMIN_EMAIL:
                    send_email(ADMIN_EMAIL, f"Expiry in 10 days: {firm_name}", admin_text, admin_html)
            except Exception as error:
                print(json.dumps({"event": "expiry_admin_email_failed", "serial": serial, "errorType": type(error).__name__}))
            for user in firm_users_for_serial(firm.get("serialKey", "")):
                email = normalize_email(user.get("email"))
                if not EMAIL_RE.fullmatch(email):
                    continue
                customer_text = (
                    f"Dear {user.get('name') or 'Customer'},\n\n"
                    f"Your TiSaKa support service for {firm_name} (serial {serial}) expires on {expires_on}.\n"
                    "Please contact TiSaKa support to renew before the expiry date.\n\n"
                    "— TiSaKa Support"
                )
                customer_html = (
                    "<div style='font-family:Arial,sans-serif;color:#173b5a'>"
                    f"<p>Dear {html_escape(user.get('name') or 'Customer')},</p>"
                    f"<p>Your TiSaKa support service for <strong>{html_escape(firm_name)}</strong> "
                    f"(serial <strong>{html_escape(serial)}</strong>) expires on <strong>{html_escape(expires_on)}</strong>.</p>"
                    "<p>Please contact TiSaKa support to renew before the expiry date.</p>"
                    "<p>— TiSaKa Support</p>"
                    "</div>"
                )
                try:
                    send_email(email, f"Your TiSaKa service expires on {expires_on}", customer_text, customer_html)
                except Exception as error:
                    print(json.dumps({"event": "expiry_customer_email_failed", "emailMasked": email[:3] + "***", "errorType": type(error).__name__}))
            try:
                customer_registry.update_item(
                    Key={"serialKey": firm["serialKey"]},
                    UpdateExpression="SET expiryReminderFor = :target, updatedAt = :now",
                    ExpressionAttributeValues={":target": target, ":now": now_iso()},
                )
            except ClientError as error:
                print(json.dumps({"event": "expiry_reminder_mark_failed", "serial": serial, "errorType": type(error).__name__}))
            reminded.append({"firmName": firm_name, "serial": serial, "expiresOn": expires_on})
        last_key = page.get("LastEvaluatedKey")
        if not last_key:
            break
        scan_kwargs["ExclusiveStartKey"] = last_key
    print(json.dumps({"event": "expiry_reminders_complete", "targetDate": target, "count": len(reminded)}))
    return {"ok": True, "targetDate": target, "reminded": reminded}


def create_ticket(event, body):
    if clean(body.get("website"), 200):
        raise HttpError(400, "Unable to submit this ticket.")
    user = get_user(event, required=False)
    if user and user.get("role") == "admin":
        raise HttpError(403, "Support team accounts manage the queue and cannot raise tickets.")
    name = clean((user or {}).get("name") or body.get("name"), 120)
    email = normalize_email((user or {}).get("email") or body.get("email"))
    phone = clean(body.get("phone"), 40)
    serial = clean(body.get("serial") or (user or {}).get("tallySerialKey"), 80)
    subject = clean(body.get("subject"), 180)
    category = clean(body.get("category"), 80)
    description = clean(body.get("description"), 8000)
    if not name or not EMAIL_RE.fullmatch(email) or not phone or not serial or not subject or category not in ALLOWED_TICKET_CATEGORIES or not description:
        raise HttpError(400, "Please complete all required ticket fields with a valid email address.")
    if user and category not in user.get("serviceCategories", []):
        raise HttpError(400, "Choose a service registered for your firm.")
    assert_ticket_service_active(serial, user)
    rate_limit("TICKET_EMAIL", email, 3600, 8)
    rate_limit("TICKET_IP", client_ip(event), 60, 3)
    current = now_iso()
    ticket_id = issue_ticket_id()
    registry = get_customer_record(normalize_serial(serial))
    firm_name = (user or {}).get("firmName") or (registry or {}).get("firmName", "")
    ticket = {
        "PK": f"TICKET#{ticket_id}",
        "SK": "META",
        "id": ticket_id,
        "name": name,
        "email": email,
        "firmName": firm_name,
        "phone": phone,
        "serial": serial,
        "subject": subject,
        "category": category,
        "description": description,
        "callback": clean(body.get("callback"), 100),
        "notifyCustomer": bool(body.get("notify")),
        "ownerEmail": email,
        "status": "Open",
        "assignee": "",
        "createdAt": current,
        "updatedAt": current,
        "GSI1PK": f"OWNER#{email}",
        "GSI1SK": f"{current}#{ticket_id}",
        "GSI2PK": "ALL_TICKETS",
        "GSI2SK": f"{current}#{ticket_id}",
    }
    table.put_item(Item=ticket)
    table.put_item(
        Item={
            "PK": f"TICKET#{ticket_id}",
            "SK": f"MESSAGE#{current}#0000",
            "ticketId": ticket_id,
            "messageId": f"{current}#0000",
            "authorEmail": email,
            "authorName": name,
            "authorRole": "customer",
            "message": description,
            "createdAt": current,
            "isInitial": True,
        }
    )
    try:
        notify_admin(ticket, "A new support ticket was created.")
    except Exception as error:
        print(json.dumps({"event": "admin_ticket_email_failed", "ticketId": ticket_id, "errorType": type(error).__name__}))
    try:
        notify_customer_ticket_created(ticket)
    except Exception as error:
        print(json.dumps({"event": "customer_ticket_email_failed", "ticketId": ticket_id, "errorType": type(error).__name__}))
    return response(201, {"ticketId": ticket_id, "status": ticket["status"], "createdAt": current})


def claim_customer_tickets(email):
    """Attach older guest tickets that used this email so they appear after login."""
    scan_kwargs = {
        "FilterExpression": "SK = :meta AND #email = :email AND (attribute_not_exists(ownerEmail) OR ownerEmail = :empty OR attribute_not_exists(GSI1PK))",
        "ExpressionAttributeNames": {"#email": "email"},
        "ExpressionAttributeValues": {":meta": "META", ":email": email, ":empty": ""},
        "ProjectionExpression": "id, createdAt, updatedAt",
    }
    claimed = 0
    while True:
        page = table.scan(**scan_kwargs)
        for item in page.get("Items", []):
            ticket_id = item.get("id")
            if not ticket_id:
                continue
            sort_key = f"{item.get('updatedAt') or item.get('createdAt') or now_iso()}#{ticket_id}"
            try:
                table.update_item(
                    Key={"PK": f"TICKET#{ticket_id}", "SK": "META"},
                    UpdateExpression="SET ownerEmail = :email, GSI1PK = :owner, GSI1SK = :sort",
                    ExpressionAttributeValues={
                        ":email": email,
                        ":owner": f"OWNER#{email}",
                        ":sort": sort_key,
                    },
                )
                claimed += 1
            except ClientError:
                continue
        last_key = page.get("LastEvaluatedKey")
        if not last_key:
            break
        scan_kwargs["ExclusiveStartKey"] = last_key
    return claimed


def list_tickets(user):
    if user.get("role") == "admin":
        result = table.query(
            IndexName="AllTicketsIndex",
            KeyConditionExpression=Key("GSI2PK").eq("ALL_TICKETS"),
            ScanIndexForward=False,
            Limit=250,
        )
    else:
        claim_customer_tickets(user["email"])
        result = table.query(
            IndexName="OwnerIndex",
            KeyConditionExpression=Key("GSI1PK").eq(f"OWNER#{user['email']}"),
            ScanIndexForward=False,
            Limit=250,
        )
    return response(200, {"tickets": result.get("Items", [])})


def get_ticket(ticket_id):
    return table.get_item(Key={"PK": f"TICKET#{ticket_id}", "SK": "META"}, ConsistentRead=True).get("Item")


def ticket_access(user, ticket):
    if not ticket:
        return False
    if user.get("role") == "admin":
        return True
    email = user.get("email", "")
    return ticket.get("ownerEmail") == email or ticket.get("email") == email


def list_messages(user, ticket_id):
    ticket = get_ticket(ticket_id)
    if not ticket_access(user, ticket):
        return response(404, {"message": "Ticket not found."})
    result = table.query(
        KeyConditionExpression=Key("PK").eq(f"TICKET#{ticket_id}") & Key("SK").begins_with("MESSAGE#"),
        ScanIndexForward=True,
    )
    return response(200, {"ticket": ticket, "messages": result.get("Items", [])})


def add_message(user, ticket_id, body):
    ticket = get_ticket(ticket_id)
    if not ticket_access(user, ticket):
        return response(404, {"message": "Ticket not found."})
    if str(ticket.get("status", "")).lower() == "resolved":
        raise HttpError(400, "This ticket is resolved. Raise a new ticket if you need more help.")
    message = clean(body.get("message"), 8000)
    if not message:
        raise HttpError(400, "A comment is required.")
    current = now_iso()
    message_id = f"{current}#{secrets.token_hex(4)}"
    is_support = user.get("role") == "admin"
    author_name = user.get("name", user["email"].split("@")[0])
    item = {
        "PK": f"TICKET#{ticket_id}",
        "SK": f"MESSAGE#{message_id}",
        "ticketId": ticket_id,
        "messageId": message_id,
        "authorEmail": user["email"],
        "authorName": author_name,
        "authorRole": "support" if is_support else "customer",
        "message": message,
        "createdAt": current,
    }
    table.put_item(Item=item)
    old_status = ticket.get("status", "")
    next_status = "Waiting on Customer" if is_support else "In Progress"
    sort_key = f"{current}#{ticket_id}"
    update_expr = "SET updatedAt = :now, GSI2SK = :sort, #status = :status"
    values = {":now": current, ":sort": sort_key, ":status": next_status}
    names = {"#status": "status"}
    if ticket.get("ownerEmail") or ticket.get("email"):
        update_expr += ", GSI1SK = :sort"
        if not ticket.get("ownerEmail"):
            update_expr += ", ownerEmail = :owner, GSI1PK = :ownerpk"
            values[":owner"] = ticket.get("email") or user["email"]
            values[":ownerpk"] = f"OWNER#{ticket.get('email') or user['email']}"
    table.update_item(
        Key={"PK": f"TICKET#{ticket_id}", "SK": "META"},
        UpdateExpression=update_expr,
        ExpressionAttributeNames=names,
        ExpressionAttributeValues=values,
    )
    ticket["status"] = next_status
    ticket["updatedAt"] = current
    try:
        if is_support:
            notify_customer_reply(ticket, message, author_name or "TiSaKa Support")
        else:
            notify_admin(
                ticket,
                "A customer commented on ticket",
                extra_lines=[f"Comment from {author_name}:", message],
                heading="Customer comment",
            )
    except Exception as error:
        print(json.dumps({"event": "ticket_reply_email_failed", "ticketId": ticket_id, "errorType": type(error).__name__}))
    notify_status_change(ticket, old_status, next_status)
    return response(201, {"messageId": message_id, "createdAt": current, "status": next_status})


def update_ticket(user, ticket_id, body):
    if user.get("role") != "admin":
        raise HttpError(403, "Support team access is required.")
    ticket = get_ticket(ticket_id)
    if not ticket:
        return response(404, {"message": "Ticket not found."})
    status = clean(body.get("status"), 40)
    assignee = clean(body.get("assignee"), 254).lower()
    if status and status not in ALLOWED_STATUSES:
        raise HttpError(400, "Choose a valid ticket status.")
    if not status and "assignee" not in body:
        raise HttpError(400, "Choose a status or assignee update.")
    old_status = ticket.get("status", "")
    current = now_iso()
    sort_key = f"{current}#{ticket_id}"
    updates = ["updatedAt = :now", "GSI2SK = :sort"]
    values = {":now": current, ":sort": sort_key}
    names = {}
    if ticket.get("ownerEmail"):
        updates.append("GSI1SK = :sort")
    if status:
        updates.append("#status = :status")
        names["#status"] = "status"
        values[":status"] = status
    if "assignee" in body:
        updates.append("assignee = :assignee")
        values[":assignee"] = assignee
    update_args = {
        "Key": {"PK": f"TICKET#{ticket_id}", "SK": "META"},
        "UpdateExpression": "SET " + ", ".join(updates),
        "ExpressionAttributeValues": values,
    }
    if names:
        update_args["ExpressionAttributeNames"] = names
    table.update_item(
        **update_args,
    )
    new_status = status or ticket["status"]
    new_assignee = assignee if "assignee" in body else ticket.get("assignee", "")
    ticket["status"] = new_status
    ticket["assignee"] = new_assignee
    ticket["updatedAt"] = current
    if status:
        notify_status_change(ticket, old_status, new_status)
    return response(200, {"ticketId": ticket_id, "status": new_status, "assignee": new_assignee, "updatedAt": current})


def handler(event, context):
    if event.get("source") == "aws.events" or event.get("detail-type") == "Scheduled Event":
        try:
            return run_expiry_reminders()
        except Exception as error:
            print(json.dumps({"event": "expiry_reminders_failed", "errorType": type(error).__name__}))
            raise
    method = (event.get("requestContext", {}).get("http", {}).get("method") or "GET").upper()
    path = (event.get("rawPath") or "/").rstrip("/") or "/"
    if method == "OPTIONS":
        return response(204)
    try:
        if method == "GET" and path == "/health":
            return response(200, {"ok": True})
        body = parse_body(event) if method in {"POST", "PATCH", "PUT"} else {}
        if method == "POST" and path == "/auth/signup/start":
            return signup_start(event, body)
        if method == "POST" and path == "/auth/signup/verify":
            return signup_verify(event, body)
        if method == "POST" and path == "/auth/login":
            return login(event, body)
        if method == "POST" and path == "/auth/reset/start":
            return reset_start(event, body)
        if method == "POST" and path == "/auth/reset/verify":
            return reset_verify(event, body)
        if method == "GET" and path == "/auth/me":
            user = get_user(event)
            return response(200, {"user": safe_profile(user)})
        if method == "POST" and path == "/auth/logout":
            logout(event)
            return response(204)
        if method == "POST" and path == "/tickets":
            return create_ticket(event, body)
        if method == "GET" and path == "/tickets":
            return list_tickets(get_user(event))
        ticket_match = re.fullmatch(r"/tickets/([A-Za-z0-9-]+)", path)
        if ticket_match and method == "GET":
            user = get_user(event)
            ticket = get_ticket(ticket_match.group(1))
            if not ticket_access(user, ticket):
                return response(404, {"message": "Ticket not found."})
            return response(200, {"ticket": ticket})
        if ticket_match and method == "PATCH":
            return update_ticket(get_user(event), ticket_match.group(1), body)
        message_match = re.fullmatch(r"/tickets/([A-Za-z0-9-]+)/messages", path)
        if message_match and method == "GET":
            return list_messages(get_user(event), message_match.group(1))
        if message_match and method == "POST":
            return add_message(get_user(event), message_match.group(1), body)
        return response(404, {"message": "Route not found."})
    except HttpError as error:
        return response(error.status, {"message": error.message})
    except ClientError as error:
        print(json.dumps({
            "event": "request_failed",
            "requestId": event.get("requestContext", {}).get("requestId"),
            "errorType": "ClientError",
            "errorCode": error.response.get("Error", {}).get("Code", ""),
            "errorMessage": error.response.get("Error", {}).get("Message", "")[:500],
            "path": path,
            "method": method,
        }))
        return response(500, {"message": "Something went wrong. Please try again."})
    except Exception as error:
        print(json.dumps({
            "event": "request_failed",
            "requestId": event.get("requestContext", {}).get("requestId"),
            "errorType": type(error).__name__,
            "errorMessage": str(error)[:500],
            "path": path,
            "method": method,
        }))
        return response(500, {"message": "Something went wrong. Please try again."})


def logout(event):
    headers = event.get("headers") or {}
    authorization = headers.get("authorization") or headers.get("Authorization") or ""
    if not authorization.startswith("Bearer "):
        return
    token = authorization[7:].strip()
    if len(token) >= 32:
        table.delete_item(Key={"PK": f"SESSION#{hash_key(token)}", "SK": "META"})
