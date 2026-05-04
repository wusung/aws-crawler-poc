import os
import urllib.request
from urllib.parse import unquote_plus

import boto3

EC2_IPV6 = os.environ["EC2_IPV6"]
EC2_PORT = os.environ.get("EC2_CALLBACK_PORT", "8080")


def lambda_handler(event, context):
    s3 = boto3.client("s3")
    processed = 0

    for record in event.get("Records", []):
        bucket = record["s3"]["bucket"]["name"]
        key = unquote_plus(record["s3"]["object"]["key"])
        print(f"reading s3://{bucket}/{key}")

        obj = s3.get_object(Bucket=bucket, Key=key)
        body = obj["Body"].read()

        url = f"http://[{EC2_IPV6}]:{EC2_PORT}/result"
        req = urllib.request.Request(
            url,
            data=body,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=10) as resp:
            print(f"EC2 callback {resp.status}: {resp.read().decode()}")
        processed += 1

    return {"statusCode": 200, "processed": processed}
