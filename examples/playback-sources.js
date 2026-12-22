"use strict";

const fs = require("node:fs");
const { VoiceClient } = require("rubika-voice-chat");

async function waitForTrack(client) {
  return new Promise((resolve, reject) => {
    const onFinished = (event) => {
      cleanup();
      resolve(event);
    };
    const onError = (error) => {
      cleanup();
      reject(error);
    };
    const cleanup = () => {
      client.removeListener("track-finished", onFinished);
      client.removeListener("track-error", onError);
    };
    client.once("track-finished", onFinished);
    client.once("track-error", onError);
  });
}

async function playAndWait(client, source, options) {
  const finished = waitForTrack(client);
  await client.play(source, options);
  return finished;
}

async function main() {
  const client = new VoiceClient(process.env.RUBIKA_SESSION_NAME || "my-voice-session");
  client.on("error", error => console.error("[voice]", error));

  try {
    await client.start();
    await client.joinVoiceChat(process.env.RUBIKA_GROUP_GUID);

    // 1. Play from a filesystem path.
    await playAndWait(client, "./music.mp3");

    // 2. Play a complete encoded audio file from memory.
    const audioBuffer = await fs.promises.readFile("./music.mp3");
    await playAndWait(client, audioBuffer, {
      name: "memory-music.mp3",
      format: "mp3",
    });

    // 3. Play from a Node.js Readable stream.
    const audioStream = fs.createReadStream("./music.mp3");
    await playAndWait(client, audioStream, {
      name: "streamed-music.mp3",
      format: "mp3",
    });

  } finally {
    await client.close();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
