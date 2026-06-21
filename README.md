<div align="center">
  <img src="public/logo.png" alt="Logo" width="128" />
  <h1>Ekosystem Worker</h1>
</div>

This project is a Cloudflare Worker that generates an `.ics` calendar feed for Wrocław's garbage pickup schedule based on the official Ekosystem API.

## Prerequisites
- Node.js (v20+)
- npm

## How to run and test locally

1. **Install dependencies:**
   ```bash
   npm install
   ```

2. **Start the local development server:**
   ```bash
   npm run dev
   ```
   This will spin up an instance of `wrangler dev` that simulates the Cloudflare edge environment, including a local instance of the `EKOSYSTEM_CACHE` KV namespace. 
   
   *Note: If you get a prompt asking whether to continue with a local KV namespace or connect to a remote one, choose the local option.*

3. **Test the UI:**
   Open your browser and navigate to the URL provided by wrangler (usually `http://localhost:8787`). You should see the configuration interface.

4. **Test the ICS endpoint:**
   Navigate to the `/calendar.ics` endpoint with appropriate parameters to verify the generated calendar feed. For example:
   ```
   http://localhost:8787/calendar.ics?id_numeru=669750&id_ulicy=953&types=papier,zmieszane
   ```

## Deployment
To deploy this project to your Cloudflare account, authenticate and run:
```bash
npm run deploy
```
