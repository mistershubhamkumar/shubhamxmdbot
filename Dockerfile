FROM quay.io/lyfe00011/md:beta
WORKDIR /root/SHUBHAM-X-MD/
COPY . .
RUN yarn install
CMD ["npm", "start"]
