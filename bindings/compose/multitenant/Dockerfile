# The deployment tooling image: the stock core image (core's own Dockerfile, NS_APP_IMAGE) with this Compose tree added
# at deploy/multitenant. Serving roles run the stock image itself (`nightscout multitenant <role>`); this image runs
# only the deployment's own steps: render and bootstrap, the primer, the connector entry, the seal loop, demo and drills.
# Nothing here changes core's files, dependencies or browser bundle.
ARG NS_APP_IMAGE
FROM ${NS_APP_IMAGE}
ARG NS_SOURCE_COMMIT
ARG NS_DEPLOY_COMMIT
ENV NS_SOURCE_COMMIT=${NS_SOURCE_COMMIT}
COPY --chown=node:node deploy/multitenant/ ./deploy/multitenant/
# Immutable image-local binding, not the host-only preparation overlay marker.
RUN node -e 'const f=require("node:fs"),pin=k=>{const v=process.env[k];if(v&&!/^[a-f0-9]{40}$/.test(v))throw Error("IMAGE_SOURCE_INVALID");return v||null;};f.writeFileSync("deploy/multitenant/.image-source.json",JSON.stringify({version:1,coreCommit:pin("NS_SOURCE_COMMIT"),deployCommit:pin("NS_DEPLOY_COMMIT")})+"\n",{mode:0o444,flag:"wx"});f.chmodSync("deploy/multitenant/.image-source.json",0o444);'
USER node
CMD ["node", "deploy/multitenant/bootstrap.js"]
