'use strict';

const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');

function normalizeDecoderSource(source) {
  if (typeof source === 'string') {
    const resolved = path.resolve(source);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Audio file does not exist: ${resolved}`);
    }
    if (!fs.statSync(resolved).isFile()) {
      throw new Error(`Audio path is not a file: ${resolved}`);
    }
    return {
      type: 'file',
      input: resolved,
      name: resolved,
      format: null,
      replayable: true,
    };
  }

  if (Buffer.isBuffer(source)) {
    return {
      type: 'buffer',
      input: source,
      name: 'buffer-audio',
      format: null,
      replayable: true,
    };
  }

  if (source instanceof Uint8Array) {
    return {
      type: 'buffer',
      input: Buffer.from(source.buffer, source.byteOffset, source.byteLength),
      name: 'buffer-audio',
      format: null,
      replayable: true,
    };
  }

  if (source && typeof source === 'object' && source.type && Object.hasOwn(source, 'input')) {
    return source;
  }

  throw new TypeError('FFmpegDecoder source must be a file path, Buffer, Uint8Array, or normalized source descriptor.');
}

class FFmpegDecoder extends EventEmitter {
  constructor({ ffmpegPath = 'ffmpeg', logger, maxBufferedBytes = 2 * 1024 * 1024 } = {}) {
    super();
    this.ffmpegPath = ffmpegPath;
    this.logger = logger;
    this.maxBufferedBytes = maxBufferedBytes;
    this.child = null;
    this.ended = false;
    this.killed = false;
    this.stderr = '';
    this.inputStream = null;
    this.inputErrorHandler = null;
    this.stdinErrorHandler = null;
    this.destroyInputOnStop = false;
  }

  start(source, { seekSeconds = 0, speed = 1, format = null, destroyInputOnStop = false } = {}, onChunk) {
    if (this.child && !this.ended && !this.killed) {
      throw new Error('FFmpegDecoder is already running.');
    }

    const normalized = normalizeDecoderSource(source);
    const sourceType = normalized.type;
    const input = normalized.input;
    const inputName = normalized.name || (sourceType === 'file' ? input : `${sourceType}-audio`);
    const inputFormat = format || normalized.format || null;
    const seek = Math.max(0, Number(seekSeconds) || 0);

    if (!['file', 'buffer', 'stream'].includes(sourceType)) {
      throw new TypeError(`Unsupported audio source type: ${sourceType}`);
    }
    if (sourceType === 'buffer' && !Buffer.isBuffer(input)) {
      throw new TypeError('Buffer audio source must contain a Buffer.');
    }
    if (sourceType === 'stream' && !(input instanceof Readable)) {
      throw new TypeError('Readable audio source must be a Node.js Readable stream.');
    }
    if (sourceType === 'file' && (!fs.existsSync(input) || !fs.statSync(input).isFile())) {
      throw new Error(`Audio file does not exist: ${input}`);
    }
    if (inputFormat && !/^[a-zA-Z0-9_+-]+$/.test(String(inputFormat))) {
      throw new TypeError('Audio format must be a valid FFmpeg demuxer name.');
    }
    if (sourceType === 'stream' && seek > 0) {
      throw new Error('Seeking is not supported for a non-replayable Readable stream.');
    }

    const filters = [];
    if (Math.abs(speed - 1) > 0.0001) filters.push(`atempo=${speed}`);
    filters.push('aresample=48000', 'aformat=sample_fmts=s16:channel_layouts=mono');

    const args = ['-hide_banner', '-loglevel', 'error', '-y'];
    if (sourceType === 'file') {
      args.push('-nostdin');
      if (seek > 0) args.push('-ss', String(seek));
      args.push('-i', input);
    } else {
      // For pipe inputs, -f is an optional input demuxer hint.
      if (inputFormat) args.push('-f', String(inputFormat));
      args.push('-i', 'pipe:0');
      // A pipe is not seekable. For replayable Buffers, FFmpeg performs
      // an accurate output-side seek by decoding and discarding earlier audio.
      if (seek > 0) args.push('-ss', String(seek));
    }

    args.push(
      '-map', '0:a:0', '-vn',
      '-af', filters.join(','),
      '-acodec', 'pcm_s16le', '-ar', '48000', '-ac', '1',
      '-f', 's16le', 'pipe:1',
    );

    this.stderr = '';
    this.ended = false;
    this.killed = false;
    this.destroyInputOnStop = Boolean(destroyInputOnStop);

    this.child = spawn(this.ffmpegPath, args, {
      stdio: [sourceType === 'file' ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });

    const child = this.child;

    child.stdout.on('data', chunk => {
      onChunk?.(chunk);
      this.emit('data', chunk);
      if (child.stdout && this.bufferedBytes?.() > this.maxBufferedBytes) child.stdout.pause();
    });

    child.stderr.on('data', chunk => {
      this.stderr = (this.stderr + chunk.toString()).slice(-8000);
    });

    if (sourceType === 'buffer') {
      this.stdinErrorHandler = error => {
        if (this.killed || this.ended || error.code === 'EPIPE') return;
        this.emit('error', new Error(`FFmpeg input failed: ${error.message}`));
      };
      child.stdin.once('error', this.stdinErrorHandler);
      child.stdin.end(input);
    } else if (sourceType === 'stream') {
      this.inputStream = input;
      this.inputErrorHandler = error => {
        if (this.killed || this.ended) return;
        this.emit('error', new Error(`Audio input stream failed: ${error.message}`));
        this.kill();
      };
      this.stdinErrorHandler = error => {
        if (this.killed || this.ended || error.code === 'EPIPE') return;
        this.emit('error', new Error(`FFmpeg input failed: ${error.message}`));
        this.kill();
      };
      input.on('error', this.inputErrorHandler);
      child.stdin.on('error', this.stdinErrorHandler);
      input.pipe(child.stdin);
    }

    child.once('error', error => {
      if (!this.killed) this.emit('error', new Error(`Failed to start FFmpeg: ${error.message}`));
    });

    child.once('close', (code, signal) => {
      this.ended = true;
      this._cleanupInput();
      this.emit('close', { code, signal, killed: this.killed, stderr: this.stderr });
      if (!this.killed && code !== 0) {
        this.emit('error', new Error(`FFmpeg exited with code ${code}: ${this.stderr.trim() || 'no diagnostic output'}`));
      }
      this.emit('end', { code, signal, killed: this.killed });
    });

    this.emit('start', {
      file: sourceType === 'file' ? input : null,
      name: inputName,
      sourceType,
      format: inputFormat,
      seekSeconds: seek,
      speed,
    });

    return this;
  }

  _cleanupInput() {
    if (this.inputStream) {
      this.inputStream.unpipe(this.child?.stdin);
      if (this.inputErrorHandler) this.inputStream.removeListener('error', this.inputErrorHandler);
      if (!this.inputStream.readableEnded && !this.inputStream.destroyed) {
        this.inputStream.pause();
        if (this.destroyInputOnStop) this.inputStream.destroy();
      }
    }
    if (this.child?.stdin && this.stdinErrorHandler) {
      this.child.stdin.removeListener('error', this.stdinErrorHandler);
    }
    this.inputStream = null;
    this.inputErrorHandler = null;
    this.stdinErrorHandler = null;
  }

  setBufferedBytesReader(reader) {
    this.bufferedBytes = reader;
  }

  resume() {
    this.child?.stdout?.resume();
  }

  pause() {
    this.child?.stdout?.pause();
  }

  kill() {
    if (!this.child || this.ended || this.killed) return;
    this.killed = true;
    this._cleanupInput();
    this.child.kill('SIGTERM');
  }
}

module.exports = { FFmpegDecoder };
