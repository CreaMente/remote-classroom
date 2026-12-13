# syntax=docker/dockerfile:1.7
# Imagen del agente de navegador: un contenedor por alumno.
#  - Chromium de Debian + Xvfb (modo con ventana virtual, UA estándar).
#  - Usuario sin privilegios, sistema de archivos de solo lectura (lo impone el driver),
#    sin capacidades y con límites de CPU/RAM/PIDs.
#  - Política gestionada de Chromium: sin gestor de contraseñas, sin descargas,
#    sin extensiones, sin páginas internas del navegador.

FROM node:22-bookworm-slim AS build
WORKDIR /src
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/agent/package.json apps/agent/
RUN npm ci --workspace apps/agent --include-workspace-root=false --ignore-scripts
COPY packages/shared packages/shared
COPY apps/agent apps/agent
RUN npm run build -w apps/agent \
 && npm prune --omit=dev --workspace apps/agent --ignore-scripts

FROM node:22-bookworm-slim
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      chromium xvfb xauth \
      fonts-noto fonts-noto-color-emoji fonts-liberation fonts-dejavu-core \
      ca-certificates tzdata dumb-init \
 && rm -rf /var/lib/apt/lists/*

COPY infra/chromium-policy.json /etc/chromium/policies/managed/remote-classroom.json

RUN useradd --create-home --home-dir /home/agent --uid 10001 agent \
 && mkdir -p /data/profile && chown agent:agent /data/profile
WORKDIR /app
COPY --from=build /src/node_modules ./node_modules
COPY --from=build /src/apps/agent/package.json ./package.json
COPY --from=build /src/apps/agent/dist ./dist

ENV NODE_ENV=production \
    HOME=/home/agent \
    CHROME_PATH=/usr/bin/chromium \
    PROFILE_DIR=/data/profile \
    AGENT_HOST=0.0.0.0 \
    AGENT_PORT=9300 \
    BROWSER_HEADLESS=auto \
    TZ=Europe/Madrid

USER agent
VOLUME ["/data/profile"]
EXPOSE 9300
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s CMD node -e "fetch('http://127.0.0.1:9300/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["dumb-init", "--"]
CMD ["node", "dist/index.js"]
