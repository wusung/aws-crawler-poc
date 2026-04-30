import os
import json
import urllib.request
from datetime import datetime

import boto3

TARGET_URL = os.environ["TARGET_URL"]
DATA_BUCKET = os.environ["DATA_BUCKET"]
RESULT_BUCKET = os.environ["RESULT_BUCKET"]


def lambda_handler(event, context):
    req = urllib.request.Request(
        TARGET_URL,
        headers={"User-Agent": "Mozilla/5.0 sandbox-public-lambda"},
    )
    with urllib.request.urlopen(req, timeout=15) as resp:
        body = resp.read()

    ts = datetime.utcnow().strftime("%Y%m%d_%H%M%S")
    s3 = boto3.client("s3")

    raw_key = f"cbc/{ts}.html"
    s3.put_object(
        Bucket=DATA_BUCKET,
        Key=raw_key,
        Body=body,
        ContentType="text/html",
    )

    result_key = f"cbc/{ts}.result.json"
    s3.put_object(
        Bucket=RESULT_BUCKET,
        Key=result_key,
        Body=json.dumps({"ts": ts, "size": len(body), "raw": raw_key}).encode(),
        ContentType="application/json",
    )

    return {"statusCode": 200, "raw": raw_key, "result": result_key}
