import { Daytona } from "@daytona/sdk";
import { ImageBuilder } from "@daytona/sdk/v2";

const imageName = process.env.DAYTONA_S3_SNAPSHOT_NAME!;
const baseImage = process.env.DAYTONA_S3_SNAPSHOT_BASE_IMAGE!;
const builder = ImageBuilder.fromRegistry(baseImage).runCommands(
  "sudo apt-get update " +
    "&& sudo apt-get install -y --no-install-recommends libfuse2 ca-certificates wget",
  'arch="$(dpkg --print-architecture | sed s/amd64/x86_64/)" ' +
    "&& wget -O /tmp/mount-s3.deb " +
    '"https://s3.amazonaws.com/mountpoint-s3-release/latest/${arch}/mount-s3.deb" ' +
    "&& sudo apt-get install -y /tmp/mount-s3.deb " +
    "&& rm /tmp/mount-s3.deb",
);

console.log(`Building Daytona image ${imageName} from ${baseImage}`);

const daytona = new Daytona();
try {
  // An identical named build returns the existing image instead of building again.
  const image = await daytona.v2.images.build(builder, { name: imageName });
  await daytona.v2.images.followBuildLogs(image.id, {
    onLogs: (chunk: string): void => {
      process.stdout.write(chunk);
    },
    timeoutSeconds: 1800,
  });
  const built = await daytona.v2.images.get(image.id, {
    wait: "ready",
    timeoutSeconds: 1800,
  });
  if (built.status !== "ready") {
    throw new Error(`Daytona image ${imageName} is ${built.status}, not ready`);
  }
  console.log(`\nDaytona image ready: ${built.name ?? built.id}`);
} finally {
  await daytona.close();
}
