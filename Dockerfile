# Development image for the npm workspace (API + Console).
FROM node:24-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/package.json
COPY apps/console/package.json apps/console/package.json
RUN npm ci --no-audit --no-fund
COPY . .
RUN mkdir -p .local
EXPOSE 3000 4100
