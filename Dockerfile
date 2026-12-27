FROM node:22-slim
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY . .
RUN mkdir -p uploads /backups && chown node:node uploads /backups
USER node
EXPOSE 5000
CMD ["node", "server.js"]
