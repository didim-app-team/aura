# docker build -f services/eval-job/Dockerfile -t aura/eval-job:local .
FROM python:3.13-slim
WORKDIR /app
COPY services/eval-job/requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY services/eval-job/runner.py services/eval-job/metrics.py ./
USER 65532:65532
# /app is read-only for this user, and DeepEval must not report usage to outside services.
ENV PYTHONUNBUFFERED=1 DEEPEVAL_TELEMETRY_OPT_OUT=1 DEEPEVAL_CACHE_FOLDER=/tmp/.deepeval
# Importing the metrics is where a wrong setting or library version breaks every score.
RUN python -c "import deepeval.metrics"
ENTRYPOINT ["python", "runner.py"]
