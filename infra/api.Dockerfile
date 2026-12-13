# syntax=docker/dockerfile:1.7
# API + interfaz web (SPA servida por la API). Los navegadores NO corren aquí:
# la API arranca un contenedor de agente por alumno (BROWSER_DRIVER=docker).

FROM node:22-bookworm-slim AS build
WORKDIR /src
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/agent/package.json apps/agent/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN npm ci --ignore-scripts && npm rebuild esbuild
COPY packages packages
COPY apps apps
RUN npm run build -w apps/api && npm run build -w apps/web \
 && npm prune --omit=dev --ignore-scripts

FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends dumb-init ca-certificates && rm -rf /var/lib/apt/lists/* \
 && useradd --create-home --uid 10002 classroom
WORKDIR /app
COPY --from=build /src/package.json ./
COPY --from=build /src/node_modules ./node_modules
COPY --from=build /src/apps/api/package.json apps/api/package.json
COPY --from=build /src/apps/api/dist apps/api/dist
COPY --from=build /src/apps/api/migrations apps/api/migrations
COPY --from=build /src/apps/web/dist apps/web/dist
ENV NODE_ENV=production PORT=8080 BROWSER_DRIVER=docker
EXPOSE 8080
# El usuario necesita pertenecer al grupo del socket de Docker (ver docker-compose.prod.yml: group_add).
USER classroom
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s CMD node -e "fetch('http://127.0.0.1:8080/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["dumb-init", "--"]
CMD ["node", "apps/api/dist/index.js"]
