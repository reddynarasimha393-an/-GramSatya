FROM node:24-alpine
WORKDIR /app
COPY package.json server.js ./
COPY public ./public
ENV PORT=3456
ENV HOST=0.0.0.0
EXPOSE 3456
VOLUME ["/app/data"]
CMD ["node", "server.js"]
