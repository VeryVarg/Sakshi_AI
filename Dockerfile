# syntax=docker/dockerfile:1

FROM node:24-bookworm-slim AS manifests
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json ./apps/api/
COPY apps/web/package.json ./apps/web/

FROM manifests AS api-build
RUN npm ci --workspace=@sakshi/api
COPY apps/api/ ./apps/api/
RUN npm run build:api

FROM manifests AS api-dependencies
RUN npm ci --workspace=@sakshi/api --omit=dev

FROM manifests AS console-build
RUN npm ci --workspace=@sakshi/web
COPY apps/web/ ./apps/web/
RUN npm run build:web

FROM nginx:stable-alpine AS console
ENV NGINX_ENVSUBST_FILTER="^(ADMIN_API_KEY|VOICE_GATEWAY_KEY)$"
COPY deploy/console.conf.template /etc/nginx/templates/default.conf.template
COPY --from=console-build /app/apps/web/dist /usr/share/nginx/html
EXPOSE 80

FROM node:24-bookworm-slim AS api
ENV NODE_ENV=production DISPATCH_ENABLED=false
WORKDIR /app
COPY --from=api-dependencies /app/node_modules ./node_modules
COPY --from=api-dependencies /app/apps/api/ ./apps/api/
COPY --from=api-build /app/apps/api/dist ./apps/api/dist
RUN install -d -o node -g node /app/apps/api/.cache/tts
WORKDIR /app/apps/api
USER node
EXPOSE 3000
CMD ["node", "dist/main.js"]
