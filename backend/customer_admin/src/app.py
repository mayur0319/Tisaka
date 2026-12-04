import hashlib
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


DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def parse_expiry(value):
    raw = clean(value, 10)
    if not raw:
        return ""
    if not DATE_RE.fullmatch(raw):
        raise ApiError(400, "Enter expiry as a valid date.")
    try:
        datetime.strptime(raw, "%Y-%m-%d")
    except ValueError as exc:
        raise ApiError(400, "Enter expiry as a valid date.") from exc
    return raw


def list_firms():
    paginator = table.meta.client.get_paginator("scan")
    items = []
    for page in paginator.paginate(
        TableName=TABLE_NAME,
        ProjectionExpression="#key, serialNumber, firmName, serviceCategories, #status, createdAt, expiresOn",
        ExpressionAttributeNames={"#key": "serialKey", "#status": "status"},
    ):
        items.extend(page.get("Items", []))
    items.sort(key=lambda item: item.get("firmName", "").casefold())
    return items


def create_firm(body, admin):
    firm_name = clean(body.get("firmName"), 180)
    serial_number = clean(body.get("serialNumber"), 100)
    serial_key = normalize_serial(serial_number)
    expires_on = parse_expiry(body.get("expiresOn"))
    supplied = body.get("serviceCategories")
    if not isinstance(supplied, list):
        supplied = []
    categories = list(dict.fromkeys(clean(value, 80) for value in supplied if clean(value, 80) in ALLOWED_CATEGORIES))
    if not firm_name:
        raise ApiError(400, "Enter the firm name.")
    if len(serial_key) < 4:
        raise ApiError(400, "Enter a valid Tally serial number.")
    if not expires_on:
        raise ApiError(400, "Enter the customer expiry date.")
    if not categories:
        raise ApiError(400, "Select at least one service category.")
    current = now_iso()
    item = {
        "serialKey": serial_key,
        "serialNumber": serial_number,
        "firmName": firm_name,
        "serviceCategories": categories,
        "expiresOn": expires_on,
        "status": "active",
        "createdAt": current,
        "updatedAt": current,
        "createdBy": admin.get("email", ""),
    }
    try:
        table.put_item(Item=item, ConditionExpression="attribute_not_exists(serialKey)")
    except ClientError as exc:
        if exc.response.get("Error", {}).get("Code") == "ConditionalCheckFailedException":
            raise ApiError(409, "That Tally serial number is already registered.")
        raise
    return item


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
        raise ApiError(404, "Not found.")
    except ApiError as exc:
        return response(exc.status, {"message": exc.message})
    except Exception:
        print("Unexpected customer-admin error")
        return response(500, {"message": "Something went wrong. Please try again."})
