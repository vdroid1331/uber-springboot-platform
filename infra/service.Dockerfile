# Used for every Java service. The jar is built first by scripts/start-all.sh --docker.
FROM eclipse-temurin:25-jre-alpine
RUN adduser -S -u 10001 app
USER app
COPY build/libs/app.jar /app.jar
ENV JAVA_TOOL_OPTIONS="-XX:MaxRAMPercentage=60"
HEALTHCHECK --interval=5s --timeout=3s --start-period=60s --retries=12 \
  CMD wget -q -O /dev/null "http://127.0.0.1:$PORT/actuator/health" || exit 1
ENTRYPOINT ["java", "-jar", "/app.jar"]
