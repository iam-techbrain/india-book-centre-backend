# India Book Centre — Backend API

Express + Sequelize + SQLite backend for inventory, schools, book bundles, student billing, and reports.

## Tech Stack
- Node.js 20+
- Express.js
- Sequelize ORM + SQLite (`data/library.db`)
- Swagger UI (`/docs`)

## Environment Variables
Copy `.env.example` to `.env` and update values as needed:
- `APP_NAME` — Application display name
- `PORT` — HTTP server port (default `5000`)
- `NODE_ENV` — `development` or `production`
- `JWT_SECRET` — Secret key for JWT authentication

## Local Development
```bash
npm install
npm run seed   # Optional: seed initial master & sample data
npm start
```

## Docker Deployment
```bash
docker compose up -d --build
```
- Exposes host port `5001` -> container port `5000`.
- Persists SQLite database in `./data:/app/data`.
- Health check endpoint: `GET /api/health`
- API Documentation: `GET /docs`

## Reference
- `table-struture.json` — Sample schema and data flow reference.
