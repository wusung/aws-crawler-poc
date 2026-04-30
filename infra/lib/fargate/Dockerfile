FROM python:3.11-slim
RUN pip install --no-cache-dir boto3
WORKDIR /app
COPY main.py /app/
CMD ["python", "main.py"]
