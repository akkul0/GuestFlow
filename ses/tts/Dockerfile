FROM python:3.11-slim
ENV PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 HF_HOME=/model
# git: ses modelinin V3 sürümü PyPI'da yok, kaynağından (sabit sürüm) kurulur
RUN apt-get update && apt-get install -y --no-install-recommends git libsndfile1 \
    && rm -rf /var/lib/apt/lists/*
# chatterbox-tts, torch 2.6 (CUDA 12.4) ile gelir; sürücü 580 bunu çalıştırır
RUN pip install "chatterbox-tts @ git+https://github.com/resemble-ai/chatterbox@ab55923c27757c90cfcc407baa57dc25a7d25217" "fastapi>=0.115" "uvicorn>=0.30" "lingua-language-detector>=2.0" "silero-vad>=5.1"
WORKDIR /app
COPY server.py .
EXPOSE 8000
CMD ["uvicorn", "server:app", "--host", "0.0.0.0", "--port", "8000"]
