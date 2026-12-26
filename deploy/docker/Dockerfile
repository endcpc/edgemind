# EdgeMind long-running Node server. Build from the repository root:
#   docker build -f deploy/docker/Dockerfile -t edgemind .
# .git is not sent to the build (.dockerignore), so pass the commit for the version shown in the UI:
#   docker build -f deploy/docker/Dockerfile --build-arg EDGEMIND_COMMIT=$(git rev-parse HEAD) \
#     --build-arg EDGEMIND_BRANCH=$(git rev-parse --abbrev-ref HEAD) -t edgemind .
# Without it the UI shows the version with commit "unknown" (and the update check stays off).
# Not at the repo root on purpose: pxxl.app's free plan treats a root Dockerfile as a (paid) Docker project.
FROM node:22-bookworm-slim AS build
WORKDIR /app
ARG EDGEMIND_COMMIT=""
ARG EDGEMIND_BRANCH=""
ENV EDGEMIND_COMMIT=$EDGEMIND_COMMIT EDGEMIND_BRANCH=$EDGEMIND_BRANCH
COPY . .
RUN npm ci --include=dev && npm run build

FROM node:22-bookworm-slim
ENV NODE_ENV=production PORT=3000
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY shared/package.json shared/
COPY web/package.json web/
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY --from=build /app/build-out/node build-out/node
COPY --from=build /app/web/dist web/dist
USER node
EXPOSE 3000
CMD ["node", "build-out/node/server.mjs"]
