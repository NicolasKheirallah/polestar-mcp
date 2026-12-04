# Build stage: compile TypeScript with dev dependencies present. The manifests
# are copied first so a source-only change reuses the npm layer.
FROM node:26-alpine@sha256:0b8e30cad39525bc7475b098af04fae90f37a981945a51bc129288087ec9129f AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci
COPY src ./src
RUN npm run build

# Runtime: production dependencies and the compiled output only.
FROM node:26-alpine@sha256:0b8e30cad39525bc7475b098af04fae90f37a981945a51bc129288087ec9129f
WORKDIR /app
ENV NODE_ENV=production
LABEL org.opencontainers.image.title="polestar-mcp" \
      org.opencontainers.image.description="Read-only MCP server for the Polestar Data Portal M2M API" \
      org.opencontainers.image.source="https://github.com/nicolaskheirallah/polestar-mcp" \
      org.opencontainers.image.licenses="MIT"
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build --chown=node:node /app/build ./build
# The stdio server holds no files under /app and needs no root. The healthcheck
# asks the entrypoint for its version, which exercises the build without a
# credential and exits before any transport is opened.
USER node
# In HTTP mode probe the running listener; in stdio mode verify the build via --version.
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD ["node", "-e", "const p=process.env.POLESTAR_HTTP_PORT;if(p&&Number(p)>0){let h=(process.env.POLESTAR_HTTP_HOST||'127.0.0.1').trim();if(h==='0.0.0.0'||h==='::'||h==='[::]')h='127.0.0.1';else if(h.includes(':')&&!h.startsWith('['))h='['+h+']';fetch('http://'+h+':'+p+'/mcp',{method:'GET'}).then(()=>process.exit(0),()=>process.exit(1));}else{const {execFileSync}=require('node:child_process');execFileSync(process.execPath,['build/server.js','--version']);}"]
# Credentials are mounted or passed at runtime, never baked in:
#   docker run -i --rm -v ~/.config/polestar-mcp:/config -e POLESTAR_ENV_FILE=/config/.env.secrets polestar-mcp
ENTRYPOINT ["node", "build/server.js"]
