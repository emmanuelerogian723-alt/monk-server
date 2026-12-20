# Monk Cloud

The key-hiding brain behind the Monk Android app. Runs on Render with zero dependencies.

Every provider key lives in environment variables on the server, never in the APK,
so anyone can install Monk and use it immediately without entering an API key.

## Endpoints

- `GET  /health` - status plus which providers are configured
- `POST /v1/chat` - LLM with tool calling (Groq first, Mistral fallback)
- `POST /v1/tts` - ElevenLabs speech, returns audio/mpeg, cached
- `POST /v1/vision` - describe an image or screen
- `POST /v1/search` - web search (Serper, Exa, then Bing)
- `POST /v1/memory/add`, `POST /v1/memory/search` - Mem0 long-term memory per user
- `POST /v1/register` - returns a stable MONK-XXXX-XXXX code per user
- `GET  /v1/prices`, `POST /v1/billing/checkout` - subscription plans via Paystack

## Deploy

Push to GitHub, then create a Render Web Service from this repo:

- Runtime: Node
- Build: `echo "no build needed"`
- Start: `node server.js`
- Health check path: `/health`

Set the environment variables listed in `render.yaml`.
