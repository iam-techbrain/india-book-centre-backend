# ==========================================
# Backend Dockerfile for India Book Centre
# ==========================================

FROM node:20-slim
WORKDIR /app

# Set production environment variables
ARG APP_NAME="India Book Centre"
ENV NODE_ENV=production
ENV PORT=5000
ENV APP_NAME=${APP_NAME}

# Install curl for Docker health checks
RUN apt-get update && apt-get install -y --no-install-recommends curl && rm -rf /var/lib/apt/lists/*

# Copy backend package manifests and install production dependencies
COPY package*.json ./
RUN npm install --omit=dev

# Copy backend source files
COPY . ./

# Ensure data directory exists for SQLite database storage
RUN mkdir -p /app/data

# Expose backend HTTP port
EXPOSE 5000

# Start backend server
CMD ["node", "server.js"]
