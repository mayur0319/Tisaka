import json
import os
import re
from datetime import datetime, timezone
from urllib import error, request

import boto3
from botocore.exceptions import ClientError


TABLE_NAME = os.environ["CUSTOMER_REGISTRY_TABLE"]
AUTH_API_URL = os.environ["AUTH_API_URL"].rstrip("/")
table = boto3.resource("dynamodb").Table(TABLE_NAME)
ALLOWED_CATEGORIES = {"Add-on", "Cloud", "Customization", "GST", "Accounting", "Inventory", "Payroll"}
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
FIRM_PROJECTION = (
    "#key, serialNumber, firmName, serviceCategories, #status, createdAt, updatedAt, "
    "expiresOn, expiresOnCloud, expiresOnCustomization, expiresOnOther, tssExpiresOn"
)


class ApiError(Exception):
    def __init__(self, status, message):
        self.status = status
        self.message = message


def response(status, body=None):
    return {
        "statusCode": status,
        "headers": {"content-type": "application/json; charset=utf-8", "cache-control": "no-store"},
        "body": "" if body is None else json.dumps(body, separators=(",", ":"), ensure_ascii=False),
    }


def now_iso():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def parse_body(event):
    raw = event.get("body") or "{}"
    try:
        value = json.loads(raw)
    except (json.JSONDecodeError, TypeError):
        raise ApiError(400, "Request body must be valid JSON.")
    if not isinstance(value, dict):
        raise ApiError(400, "Request body must be a JSON object.")
    return value


def normalize_serial(value):
    return re.sub(r"[^A-Za-z0-9]", "", str(value or "")).upper()


def clean(value, limit):
    return str(value or "").strip()[:limit]


def require_admin(event):
    headers = event.get("headers") or {}
    authorization = headers.get("authorization") or headers.get("Authorization") or ""
    if not authorization.startswith("Bearer "):
        raise ApiError(401, "Sign in is required.")
    req = request.Request(
        f"{AUTH_API_URL}/auth/me",
        headers={"authorization": authorization},
        method="GET",
    )
    try:
        with request.urlopen(req, timeout=6) as result:
            profile = json.loads(result.read().decode("utf-8")).get("user", {})
    except error.HTTPError as exc:
        if exc.code in (401, 403):
            raise ApiError(401, "Your session has expired. Please sign in again.")
        raise ApiError(502, "Could not validate your support-team access.")
    except Exception:
        raise ApiError(502, "Could not validate your support-team access.")
    if profile.get("role") != "admin":
        raise ApiError(403, "Support team access is required.")
    return profile


def parse_expiry(value, required=False, label="expiry date"):
    raw = clean(value, 10)
    if not raw:
        if required:
            raise ApiError(400, f"Enter the {label}.")
        return ""
    if not DATE_RE.fullmatch(raw):
        raise ApiError(400, f"Enter a valid {label}.")
    try:
        datetime.strptime(raw, "%Y-%m-%d")
    except ValueError as exc:
        raise ApiError(400, f"Enter a valid {label}.") from exc
    return raw


def normalize_firm(item):
    if not item:
        return item
    other = clean(item.get("expiresOnOther"), 10) or clean(item.get("expiresOn"), 10)
    return {
        "serialKey": item.get("serialKey", ""),
        "serialNumber": item.get("serialNumber", ""),
        "firmName": item.get("firmName", ""),
        "serviceCategories": item.get("serviceCategories") or [],
        "status": item.get("status") or "active",
        "createdAt": item.get("createdAt", ""),
        "updatedAt": item.get("updatedAt", ""),
        "expiresOnCloud": clean(item.get("expiresOnCloud"), 10),
        "expiresOnCustomization": clean(item.get("expiresOnCustomization"), 10),
        "expiresOnOther": other,
        "expiresOn": other,
        "tssExpiresOn": clean(item.get("tssExpiresOn"), 10),
    }


def list_firms():
    paginator = table.meta.client.get_paginator("scan")
    items = []
    for page in paginator.paginate(
        TableName=TABLE_NAME,
        ProjectionExpression=FIRM_PROJECTION,
        ExpressionAttributeNames={"#key": "serialKey", "#status": "status"},
    ):
        items.extend(normalize_firm(item) for item in page.get("Items", []))
    items.sort(key=lambda item: item.get("firmName", "").casefold())
    return items


def get_firm(serial_key):
    item = table.get_item(Key={"serialKey": serial_key}, ConsistentRead=True).get("Item")
    return normalize_firm(item) if item else None


def create_firm(body, admin):
    firm_name = clean(body.get("firmName"), 180)
    serial_number = clean(body.get("serialNumber"), 100)
    serial_key = normalize_serial(serial_number)
    expires_cloud = parse_expiry(body.get("expiresOnCloud"), label="Cloud services expiry")
    expires_custom = parse_expiry(body.get("expiresOnCustomization"), label="Customisation services expiry")
    expires_other = parse_expiry(
        body.get("expiresOnOther") or body.get("expiresOn"),
        required=True,
        label="Other services expiry",
    )
    tss_expires = parse_expiry(body.get("tssExpiresOn"), label="TSS expiry")
    supplied = body.get("serviceCategories")
    if not isinstance(supplied, list):
        supplied = []
    categories = list(dict.fromkeys(clean(value, 80) for value in supplied if clean(value, 80) in ALLOWED_CATEGORIES))
    if not firm_name:
        raise ApiError(400, "Enter the firm name.")
    if len(serial_key) < 4:
        raise ApiError(400, "Enter a valid serial number.")
    if not categories:
        raise ApiError(400, "Select at least one service category.")
    if "Cloud" in categories and not expires_cloud:
        raise ApiError(400, "Enter the Cloud services expiry date.")
    if "Customization" in categories and not expires_custom:
        raise ApiError(400, "Enter the Customisation services expiry date.")
    current = now_iso()
    item = {
        "serialKey": serial_key,
        "serialNumber": serial_number,
        "firmName": firm_name,
        "serviceCategories": categories,
        "expiresOn": expires_other,
        "expiresOnOther": expires_other,
        "expiresOnCloud": expires_cloud,
        "expiresOnCustomization": expires_custom,
        "tssExpiresOn": tss_expires,
        "status": "active",
        "createdAt": current,
        "updatedAt": current,
        "createdBy": admin.get("email", ""),
    }
    try:
        table.put_item(Item=item, ConditionExpression="attribute_not_exists(serialKey)")
    except ClientError as exc:
        if exc.response.get("Error", {}).get("Code") == "ConditionalCheckFailedException":
            raise ApiError(409, "That serial number is already registered.")
        raise
    return normalize_firm(item)


def update_firm(serial_key, body):
    existing = table.get_item(Key={"serialKey": serial_key}, ConsistentRead=True).get("Item")
    if not existing:
        raise ApiError(404, "Firm not found.")
    updates = ["updatedAt = :now"]
    values = {":now": now_iso()}
    names = {}

    if "firmName" in body:
        firm_name = clean(body.get("firmName"), 180)
        if not firm_name:
            raise ApiError(400, "Enter the firm name.")
        updates.append("firmName = :firmName")
        values[":firmName"] = firm_name

    if "serviceCategories" in body:
        supplied = body.get("serviceCategories")
        if not isinstance(supplied, list):
            raise ApiError(400, "Select at least one service category.")
        categories = list(dict.fromkeys(clean(value, 80) for value in supplied if clean(value, 80) in ALLOWED_CATEGORIES))
        if not categories:
            raise ApiError(400, "Select at least one service category.")
        updates.append("serviceCategories = :categories")
        values[":categories"] = categories

    if "status" in body:
        status = clean(body.get("status"), 20).lower()
        if status not in {"active", "inactive"}:
            raise ApiError(400, "Status must be active or inactive.")
        updates.append("#status = :status")
        names["#status"] = "status"
        values[":status"] = status

    if "expiresOnCloud" in body:
        updates.append("expiresOnCloud = :cloud")
        values[":cloud"] = parse_expiry(body.get("expiresOnCloud"), label="Cloud services expiry")
    if "expiresOnCustomization" in body:
        updates.append("expiresOnCustomization = :custom")
        values[":custom"] = parse_expiry(body.get("expiresOnCustomization"), label="Customisation services expiry")
    if "expiresOnOther" in body or "expiresOn" in body:
        other = parse_expiry(body.get("expiresOnOther") or body.get("expiresOn"), label="Other services expiry")
        updates.append("expiresOnOther = :other")
        updates.append("expiresOn = :other")
        values[":other"] = other
    if "tssExpiresOn" in body:
        updates.append("tssExpiresOn = :tss")
        values[":tss"] = parse_expiry(body.get("tssExpiresOn"), label="TSS expiry")

    if len(updates) == 1:
        raise ApiError(400, "No firm updates were provided.")

    args = {
        "Key": {"serialKey": serial_key},
        "UpdateExpression": "SET " + ", ".join(updates),
        "ExpressionAttributeValues": values,
        "ReturnValues": "ALL_NEW",
    }
    if names:
        args["ExpressionAttributeNames"] = names
    result = table.update_item(**args)
    return normalize_firm(result.get("Attributes") or existing)


def handler(event, context):
    method = (event.get("requestContext", {}).get("http", {}).get("method") or "GET").upper()
    path = (event.get("rawPath") or "/").rstrip("/") or "/"
    if method == "OPTIONS":
        return response(204)
    try:
        admin = require_admin(event)
        if method == "GET" and path == "/firms":
            return response(200, {"firms": list_firms()})
        if method == "POST" and path == "/firms":
            item = create_firm(parse_body(event), admin)
            return response(201, {"firm": item})
        firm_match = re.fullmatch(r"/firms/([A-Za-z0-9]+)", path)
        if firm_match and method == "GET":
            firm = get_firm(firm_match.group(1))
            if not firm:
                raise ApiError(404, "Firm not found.")
            return response(200, {"firm": firm})
        if firm_match and method == "PATCH":
            firm = update_firm(firm_match.group(1), parse_body(event))
            return response(200, {"firm": firm})
        raise ApiError(404, "Not found.")
    except ApiError as exc:
        return response(exc.status, {"message": exc.message})
    except Exception:
        print("Unexpected customer-admin error")
        return response(500, {"message": "Something went wrong. Please try again."})
