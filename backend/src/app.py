import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import time
from datetime import datetime, timezone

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


def normalize_email(value):
    return clean(value, 254).casefold()


def normalize_serial(value):
    return re.sub(r"[^A-Za-z0-9]", "", clean(value, 100)).upper()


def get_customer_record(serial_key):
    if not serial_key:
        return None
    return customer_registry.get_item(Key={"serialKey": serial_key}, ConsistentRead=True).get("Item")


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
    if not customer or customer.get("status") != "active":
        raise HttpError(400, "This Tally serial number is not registered. Contact TiSaKa support to onboard your firm.")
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
    if not customer or customer.get("status") != "active":
        raise HttpError(400, "This Tally serial number is no longer registered. Contact TiSaKa support.")
    role = "admin" if email in ADMIN_EMAILS else "customer"
    current = now_iso()
    user = {
        "PK": f"USER#{email}",
        "SK": "PROFILE",
        "email": email,
        "name": challenge.get("name", ""),
        "passwordHash": challenge["passwordHash"],
        "role": role,
        "tallySerialKey": customer["serialKey"],
        "firmName": customer["firmName"],
        "serviceCategories": customer["serviceCategories"],
        "authVersion": 1,
        "createdAt": current,
        "updatedAt": current,
    }
    try:
        table.meta.client.transact_write_items(
            TransactItems=[
                {
                    "Put": {
                        "TableName": TABLE_NAME,
                        "Item": _ddb_item(user),
                        "ConditionExpression": "attribute_not_exists(PK)",
                    }
                },
                {
                    "Delete": {
                        "TableName": TABLE_NAME,
                        "Key": _ddb_item({"PK": f"AUTH#{email}", "SK": "OTP#SIGNUP"}),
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
            raise HttpError(409, "This account could not be created. Please start signup again.")
        raise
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

    serializer = TypeSerializer()
    return {key: serializer.serialize(item) for key, item in value.items()}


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
    return f"TSK-{now_epoch():x}-{secrets.token_hex(3).upper()}"


def notify_admin(ticket, message_prefix="A new support ticket was created."):
    if not ADMIN_EMAIL:
        return
    details = [
            f"{message_prefix} {ticket['id']}",
            f"Subject: {ticket['subject']}",
            f"Customer: {ticket['name']} ({ticket['email']})",
            f"Category: {ticket['category']}",
            f"Phone: {ticket['phone']}",
            f"Tally serial: {ticket['serial']}",
            f"Request: {ticket['description']}",
        ]
    if ticket.get("firmName"):
        details.insert(3, f"Firm: {ticket['firmName']}")
    text = "\\n".join(details)
    send_email(ADMIN_EMAIL, f"TISAKA ticket {ticket['id']}: {ticket['subject']}", text)


def create_ticket(event, body):
    if clean(body.get("website"), 200):
        raise HttpError(400, "Unable to submit this ticket.")
    user = get_user(event, required=False)
    name = clean((user or {}).get("name") or body.get("name"), 120)
    email = normalize_email((user or {}).get("email") or body.get("email"))
    phone = clean(body.get("phone"), 40)
    serial = clean(body.get("serial"), 80)
    subject = clean(body.get("subject"), 180)
    category = clean(body.get("category"), 80)
    description = clean(body.get("description"), 8000)
    if not name or not EMAIL_RE.fullmatch(email) or not phone or not serial or not subject or category not in ALLOWED_TICKET_CATEGORIES or not description:
        raise HttpError(400, "Please complete all required ticket fields with a valid email address.")
    if user and user.get("role") != "admin" and category not in user.get("serviceCategories", []):
        raise HttpError(400, "Choose a service registered for your firm.")
    rate_limit("TICKET_EMAIL", email, 3600, 8)
    rate_limit("TICKET_IP", client_ip(event), 60, 3)
    current = now_iso()
    ticket_id = issue_ticket_id()
    ticket = {
        "PK": f"TICKET#{ticket_id}",
        "SK": "META",
        "id": ticket_id,
        "name": name,
        "email": email,
        "firmName": (user or {}).get("firmName", ""),
        "phone": phone,
        "serial": serial,
        "subject": subject,
        "category": category,
        "description": description,
        "callback": clean(body.get("callback"), 100),
        "notifyCustomer": bool(body.get("notify")),
        "ownerEmail": user["email"] if user else "",
        "status": "Open",
        "assignee": "",
        "createdAt": current,
        "updatedAt": current,
        "GSI1PK": f"OWNER#{user['email']}" if user else None,
        "GSI1SK": f"{current}#{ticket_id}" if user else None,
        "GSI2PK": "ALL_TICKETS",
        "GSI2SK": f"{current}#{ticket_id}",
    }
    table.put_item(Item={key: value for key, value in ticket.items() if value is not None})
    try:
        notify_admin(ticket)
    except Exception as error:
        print(json.dumps({"event": "admin_ticket_email_failed", "ticketId": ticket_id, "errorType": type(error).__name__}))
    return response(201, {"ticketId": ticket_id, "status": ticket["status"], "createdAt": current})


def list_tickets(user):
    if user.get("role") == "admin":
        result = table.query(
            IndexName="AllTicketsIndex",
            KeyConditionExpression=Key("GSI2PK").eq("ALL_TICKETS"),
            ScanIndexForward=False,
            Limit=100,
        )
    else:
        result = table.query(
            IndexName="OwnerIndex",
            KeyConditionExpression=Key("GSI1PK").eq(f"OWNER#{user['email']}"),
            ScanIndexForward=False,
            Limit=100,
        )
    return response(200, {"tickets": result.get("Items", [])})


def get_ticket(ticket_id):
    return table.get_item(Key={"PK": f"TICKET#{ticket_id}", "SK": "META"}, ConsistentRead=True).get("Item")


def ticket_access(user, ticket):
    if not ticket:
        return False
    return user.get("role") == "admin" or ticket.get("ownerEmail") == user.get("email")


def list_messages(user, ticket_id):
    ticket = get_ticket(ticket_id)
    if not ticket_access(user, ticket):
        return response(404, {"message": "Ticket not found."})
    result = table.query(
        KeyConditionExpression=Key("PK").eq(f"TICKET#{ticket_id}") & Key("SK").begins_with("MESSAGE#"),
        ScanIndexForward=True,
    )
    return response(200, {"messages": result.get("Items", [])})


def add_message(user, ticket_id, body):
    ticket = get_ticket(ticket_id)
    if not ticket_access(user, ticket):
        return response(404, {"message": "Ticket not found."})
    message = clean(body.get("message"), 8000)
    if not message:
        raise HttpError(400, "A reply message is required.")
    current = now_iso()
    message_id = f"{current}#{secrets.token_hex(4)}"
    item = {
        "PK": f"TICKET#{ticket_id}",
        "SK": f"MESSAGE#{message_id}",
        "ticketId": ticket_id,
        "messageId": message_id,
        "authorEmail": user["email"],
        "authorName": user.get("name", user["email"].split("@")[0]),
        "authorRole": "support" if user.get("role") == "admin" else "customer",
        "message": message,
        "createdAt": current,
    }
    table.put_item(Item=item)
    sort_key = f"{current}#{ticket_id}"
    update_expr = "SET updatedAt = :now, GSI2SK = :sort"
    values = {":now": current, ":sort": sort_key}
    if ticket.get("ownerEmail"):
        update_expr += ", GSI1SK = :sort"
    table.update_item(
        Key={"PK": f"TICKET#{ticket_id}", "SK": "META"},
        UpdateExpression=update_expr,
        ExpressionAttributeValues=values,
    )
    try:
        if user.get("role") == "admin" and ticket.get("notifyCustomer"):
            send_email(ticket["email"], f"Update on TISAKA ticket {ticket_id}", f"TISAKA Support replied to your ticket. Sign in to view the reply: {ticket['subject']}")
        elif user.get("role") != "admin":
            notify_admin(ticket, "A customer replied to ticket")
    except Exception as error:
        print(json.dumps({"event": "ticket_reply_email_failed", "ticketId": ticket_id, "errorType": type(error).__name__}))
    return response(201, {"messageId": message_id, "createdAt": current})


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
    return response(200, {"ticketId": ticket_id, "status": status or ticket["status"], "assignee": assignee if "assignee" in body else ticket.get("assignee", ""), "updatedAt": current})


def handler(event, context):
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
    except Exception as error:
        print(json.dumps({"event": "request_failed", "requestId": event.get("requestContext", {}).get("requestId"), "errorType": type(error).__name__}))
        return response(500, {"message": "Something went wrong. Please try again."})


def logout(event):
    headers = event.get("headers") or {}
    authorization = headers.get("authorization") or headers.get("Authorization") or ""
    if not authorization.startswith("Bearer "):
        return
    token = authorization[7:].strip()
    if len(token) >= 32:
        table.delete_item(Key={"PK": f"SESSION#{hash_key(token)}", "SK": "META"})
