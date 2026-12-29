FROM nginx:stable-alpine
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY index.html *.js /usr/share/nginx/html/
EXPOSE 80
