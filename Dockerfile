# hatch runs its TypeScript sources directly on Node.js (type stripping), so there is no build step.
FROM node:26-slim

ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src

# The SQLite database lives here; mount a volume to keep it across container replacements.
# (Not used when DATABASE_URL points hatch at a PostgreSQL database.)
RUN mkdir /data && chown node:node /data
VOLUME /data
ENV DATABASE_PATH=/data/hatch.db PORT=8787

USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s \
  CMD node -e "fetch('http://127.0.0.1:' + process.env.PORT + '/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"

CMD ["node", "src/main.ts"]
