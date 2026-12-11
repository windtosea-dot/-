FROM node:20-alpine

WORKDIR /app

COPY package.json ./
COPY server.js ./
COPY city-codes.js ./
COPY selectors.json ./
COPY job-workbench.html ./

ENV PORT=8788
ENV NODE_ENV=production

RUN mkdir -p /app/.cache

EXPOSE 8788

CMD ["node", "server.js"]
