import os
import urllib.request
from datetime import datetime

import boto3

TARGET_URL = os.environ.get("TARGET_URL", "https://www.cbc.gov.tw/tw/lp-645-1.html")


def main():
    bucket = os.environ["S3_FILE_BUCKET"]
    req = urllib.request.Request(
        TARGET_URL,
        headers={"User-Agent": "Mozilla/5.0 sandbox-fargate"},
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        body = resp.read()

    ts = datetime.utcnow().strftime("%Y%m%d_%H%M%S")
    key = f"cbc/{ts}.fargate.html"
    boto3.client("s3").put_object(
        Bucket=bucket,
        Key=key,
        Body=body,
        ContentType="text/html",
    )
    print(f"saved s3://{bucket}/{key}")


if __name__ == "__main__":
    main()
