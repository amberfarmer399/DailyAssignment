FROM node:22-alpine

WORKDIR /usr/src/app

# Copy package manifest and install production dependencies
COPY package.json ./
RUN npm install --omit=dev && mkdir -p /data/ledger && chown -R node:node /usr/src/app /data/ledger

# Copy application source and database bootstrap SQL
COPY --chown=node:node src ./src
COPY --chown=node:node db ./db

USER node

ENV NODE_ENV=production
ENV PORT=3007
ENV LEDGER_STORAGE_PATH=/data/ledger/ledger-state.json

EXPOSE 3007

CMD ["node", "src/server.js"]
