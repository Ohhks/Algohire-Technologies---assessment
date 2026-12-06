FROM node:22-alpine AS base
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
COPY tests ./tests
COPY scripts ./scripts
RUN npm run build
EXPOSE 4001 4002 4003 4004 4005
CMD ["npm", "run", "start:gateway"]
