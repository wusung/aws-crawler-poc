import json
import os
import sys
import urllib.request
from datetime import datetime, timezone

import boto3


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def emit(payload: dict) -> None:
    print(json.dumps(payload, ensure_ascii=True), flush=True)


def build_s3_prefix(job_type: str, job_id: str, started_at: datetime) -> str:
    return f"{job_type}/{started_at:%Y/%m/%d}/{job_id}"


def main():
    job_id = os.environ["JOB_ID"]
    job_type = os.environ["JOB_TYPE"]
    trigger_type = os.environ["TRIGGER_TYPE"]
    target_url = os.environ["TARGET_URL"]
    data_bucket = os.environ["S3_FILE_BUCKET"]
    result_bucket = os.environ["S3_RESULT_BUCKET"]
    timeout_seconds = int(os.environ.get("JOB_TIMEOUT_SECONDS", "600"))
    started_dt = datetime.now(timezone.utc)
    started_at = started_dt.isoformat()

    emit(
        {
            "event": "job_started",
            "jobId": job_id,
            "jobType": job_type,
            "triggerType": trigger_type,
            "targetUrl": target_url,
            "startedAt": started_at,
            "status": "running",
        }
    )

    try:
        req = urllib.request.Request(
            target_url,
            headers={"User-Agent": "Mozilla/5.0 sandbox-fargate"},
        )
        with urllib.request.urlopen(req, timeout=timeout_seconds) as resp:
            body = resp.read()

        prefix = build_s3_prefix(job_type, job_id, started_dt)
        raw_key = f"{prefix}/raw.html"
        result_key = f"{prefix}/result.json"

        boto3.client("s3").put_object(
            Bucket=data_bucket,
            Key=raw_key,
            Body=body,
            ContentType="text/html",
        )

        result_payload = {
            "jobId": job_id,
            "jobType": job_type,
            "triggerType": trigger_type,
            "targetUrl": target_url,
            "status": "success",
            "resultSize": len(body),
            "startedAt": started_at,
            "finishedAt": utc_now(),
            "rawKey": raw_key,
        }
        boto3.client("s3").put_object(
            Bucket=result_bucket,
            Key=result_key,
            Body=json.dumps(result_payload).encode(),
            ContentType="application/json",
        )
        emit({**result_payload, "event": "job_finished", "resultKey": result_key})
        return 0
    except Exception as exc:
        emit(
            {
                "event": "job_failed",
                "jobId": job_id,
                "jobType": job_type,
                "triggerType": trigger_type,
                "targetUrl": target_url,
                "status": "failed",
                "errorMessage": str(exc),
                "finishedAt": utc_now(),
            }
        )
        return 1


if __name__ == "__main__":
    sys.exit(main())
