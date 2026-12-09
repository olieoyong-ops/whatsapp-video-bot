# WhatsApp Video Optimizer Bot

A private WhatsApp Cloud API bot that receives a video you send on WhatsApp, optimizes it with FFmpeg (`H.264 Main` without B-frames + `AAC`, `yuv420p`, `faststart`, `<= 15 MB`), and sends it back in the same chat so you can tap **Forward → My Status**.

## 1. Run Locally & Test

Requires **Node.js 18+** and **FFmpeg/FFprobe** installed on your machine.

```bash
cp .env.example .env
# Edit .env with your Meta credentials and your WhatsApp number in OWNER_ALLOWLIST
npm test
npm start
```

## 2. Deploy to Google Cloud Run

```bash
gcloud run deploy whatsapp-video-optimizer \
  --source . \
  --region asia-southeast1 \
  --platform managed \
  --allow-unauthenticated \
  --memory 2Gi \
  --cpu 2 \
  --timeout 900 \
  --concurrency 2 \
  --set-env-vars "GRAPH_API_VERSION=v27.0,OWNER_ALLOWLIST=60123456789,VERIFY_TOKEN=your_verify_token,PHONE_NUMBER_ID=your_phone_number_id" \
  --set-secrets "WHATSAPP_TOKEN=WHATSAPP_TOKEN:latest,APP_SECRET=APP_SECRET:latest"
```

*(For quick testing, you can pass `WHATSAPP_TOKEN` and `APP_SECRET` via `--set-env-vars`, then move them to Google Secret Manager before long-term use.)*

## 3. Connect Meta WhatsApp Cloud API

1. In [Meta for Developers](https://developers.facebook.com/), open your app → **WhatsApp > Configuration** (or **Use cases > Customize > Configuration**).
2. Set **Callback URL** to `https://<your-cloud-run-url>/webhook`.
3. Set **Verify token** to the exact `VERIFY_TOKEN` you configured.
4. Click **Verify and save**, then subscribe to the **`messages`** webhook field.
5. Send a video from your allowed WhatsApp number to your business bot number, wait for the optimized MP4 reply, and tap **Forward → My Status**.
