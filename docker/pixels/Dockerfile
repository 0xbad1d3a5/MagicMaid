FROM golang:1.27-alpine AS build
WORKDIR /src
COPY go.mod go.sum main.go ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o /pixels .

FROM scratch
COPY --from=build /pixels /pixels
USER 65534:65534
ENTRYPOINT ["/pixels"]
