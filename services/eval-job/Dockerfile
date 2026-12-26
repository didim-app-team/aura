# docker build -f services/eval-job/Dockerfile -t aura/eval-job:local .
FROM python:3.13-slim
WORKDIR /app
COPY services/eval-job/requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY services/eval-job/runner.py services/eval-job/metrics.py ./
USER 65532:65532
ENV PYTHONUNBUFFERED=1
ENTRYPOINT ["python", "runner.py"]
