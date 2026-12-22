FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS build
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json README.md ./
COPY src ./src
COPY web ./web
COPY docs/agent-guide.md docs/tool-reference.md docs/remote.md ./docs/
COPY scripts/pack-release.mjs ./scripts/
RUN npm run pack:release && npm prune --omit=dev --ignore-scripts

FROM mcr.microsoft.com/playwright:v1.66.1-noble@sha256:6e51ecafc37cbc4a35e851b5610767561f89e7f0de7d2e91032b74a24f854199
WORKDIR /app
COPY --from=build /usr/local/bin/node /usr/local/bin/node
COPY --from=build /build/node_modules ./node_modules
COPY --from=build /build/dist/release/package/ ./
RUN mkdir -p /data && chown pwuser:pwuser /data && chmod 700 /data && node dist/index.js --version
ENV NODE_ENV=production DESMOS_REMOTE_MODE=hosted DESMOS_REMOTE_HOST=0.0.0.0 DESMOS_REMOTE_PORT=3000 DESMOS_REMOTE_DATA_DIR=/data
USER pwuser
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD ["node","-e","const http=require('node:http'); http.get({host:'127.0.0.1',port:process.env.DESMOS_REMOTE_PORT,path:'/health/ready',headers:{host:new URL(process.env.DESMOS_PUBLIC_ORIGIN).host}},r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"]
CMD ["node","dist/index.js","serve"]
