FROM node:24-slim
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
USER node
# Node 24 strips TypeScript types natively, so there is no build step.
# Cloud Run (`gcloud run deploy --source .`) uses this default; compose overrides the command per service.
ENV STORE=firestore
CMD ["node", "src/main.ts", "server"]
