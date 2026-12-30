const importMetaUrl = require("url").pathToFileURL(__filename).href;
"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __commonJS = (cb, mod) => function __require() {
  return mod || (0, cb[__getOwnPropNames(cb)[0]])((mod = { exports: {} }).exports, mod), mod.exports;
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));

// node_modules/ws/lib/constants.js
var require_constants = __commonJS({
  "node_modules/ws/lib/constants.js"(exports2, module2) {
    "use strict";
    var BINARY_TYPES = ["nodebuffer", "arraybuffer", "fragments"];
    var hasBlob = typeof Blob !== "undefined";
    if (hasBlob) BINARY_TYPES.push("blob");
    module2.exports = {
      BINARY_TYPES,
      CLOSE_TIMEOUT: 3e4,
      EMPTY_BUFFER: Buffer.alloc(0),
      GUID: "258EAFA5-E914-47DA-95CA-C5AB0DC85B11",
      hasBlob,
      kForOnEventAttribute: /* @__PURE__ */ Symbol("kIsForOnEventAttribute"),
      kListener: /* @__PURE__ */ Symbol("kListener"),
      kStatusCode: /* @__PURE__ */ Symbol("status-code"),
      kWebSocket: /* @__PURE__ */ Symbol("websocket"),
      NOOP: () => {
      }
    };
  }
});

// node_modules/ws/lib/buffer-util.js
var require_buffer_util = __commonJS({
  "node_modules/ws/lib/buffer-util.js"(exports2, module2) {
    "use strict";
    var { websocketMask, websocketUnmask } = require("http");
    var {
      types: { isAnyArrayBuffer }
    } = require("util");
    var { EMPTY_BUFFER } = require_constants();
    var FastBuffer = Buffer[Symbol.species];
    function concat(list, totalLength) {
      if (list.length === 0) return EMPTY_BUFFER;
      if (list.length === 1) return list[0];
      const target = Buffer.allocUnsafe(totalLength);
      let offset = 0;
      for (let i = 0; i < list.length; i++) {
        const buf = list[i];
        target.set(buf, offset);
        offset += buf.length;
      }
      if (offset < totalLength) {
        return new FastBuffer(target.buffer, target.byteOffset, offset);
      }
      return target;
    }
    function concatSlow(list, totalLength) {
      if (list.length === 0) return EMPTY_BUFFER;
      if (list.length === 1) {
        const buf = list[0];
        if (buf.length === buf.buffer.byteLength) return buf;
        const target2 = Buffer.allocUnsafeSlow(buf.length);
        target2.set(buf);
        return target2;
      }
      const target = Buffer.allocUnsafeSlow(totalLength);
      let offset = 0;
      for (let i = 0; i < list.length; i++) {
        const buf = list[i];
        target.set(buf, offset);
        offset += buf.length;
      }
      if (offset < totalLength) {
        return new FastBuffer(target.buffer, target.byteOffset, offset);
      }
      return target;
    }
    function _mask(source, mask, output, offset, length) {
      for (let i = 0; i < length; i++) {
        output[offset + i] = source[i] ^ mask[i & 3];
      }
    }
    function _unmask(buffer, mask) {
      for (let i = 0; i < buffer.length; i++) {
        buffer[i] ^= mask[i & 3];
      }
    }
    function toArrayBuffer(buf) {
      if (buf.length === buf.buffer.byteLength) {
        return buf.buffer;
      }
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length);
    }
    function toBuffer(data) {
      toBuffer.readOnly = true;
      if (Buffer.isBuffer(data)) return data;
      let buf;
      if (isAnyArrayBuffer(data)) {
        buf = new FastBuffer(data);
      } else if (ArrayBuffer.isView(data)) {
        buf = new FastBuffer(data.buffer, data.byteOffset, data.byteLength);
      } else {
        buf = Buffer.from(data);
        toBuffer.readOnly = false;
      }
      return buf;
    }
    module2.exports = {
      concat,
      concatSlow,
      mask: _mask,
      toArrayBuffer,
      toBuffer,
      unmask: _unmask
    };
    if (websocketMask) {
      module2.exports.mask = function(source, mask, output, offset, length) {
        if (length < 24) _mask(source, mask, output, offset, length);
        else websocketMask(source, mask, output, offset, length);
      };
      module2.exports.unmask = function(buffer, mask) {
        if (buffer.length < 24) _unmask(buffer, mask);
        else websocketUnmask(buffer, mask);
      };
    } else if (!process.env.WS_NO_BUFFER_UTIL) {
      try {
        const bufferUtil = require("bufferutil");
        module2.exports.mask = function(source, mask, output, offset, length) {
          if (length < 48) _mask(source, mask, output, offset, length);
          else bufferUtil.mask(source, mask, output, offset, length);
        };
        module2.exports.unmask = function(buffer, mask) {
          if (buffer.length < 32) _unmask(buffer, mask);
          else bufferUtil.unmask(buffer, mask);
        };
      } catch (e) {
      }
    }
  }
});

// node_modules/ws/lib/limiter.js
var require_limiter = __commonJS({
  "node_modules/ws/lib/limiter.js"(exports2, module2) {
    "use strict";
    var kDone = /* @__PURE__ */ Symbol("kDone");
    var kRun = /* @__PURE__ */ Symbol("kRun");
    var Limiter = class {
      /**
       * Creates a new `Limiter`.
       *
       * @param {Number} [concurrency=Infinity] The maximum number of jobs allowed
       *     to run concurrently
       */
      constructor(concurrency) {
        this[kDone] = () => {
          this.pending--;
          this[kRun]();
        };
        this.concurrency = concurrency || Infinity;
        this.jobs = [];
        this.pending = 0;
      }
      /**
       * Adds a job to the queue.
       *
       * @param {Function} job The job to run
       * @public
       */
      add(job) {
        this.jobs.push(job);
        this[kRun]();
      }
      /**
       * Removes a job from the queue and runs it if possible.
       *
       * @private
       */
      [kRun]() {
        if (this.pending === this.concurrency) return;
        if (this.jobs.length) {
          const job = this.jobs.shift();
          this.pending++;
          job(this[kDone]);
        }
      }
    };
    module2.exports = Limiter;
  }
});

// node_modules/ws/lib/permessage-deflate.js
var require_permessage_deflate = __commonJS({
  "node_modules/ws/lib/permessage-deflate.js"(exports2, module2) {
    "use strict";
    var zlib = require("zlib");
    var bufferUtil = require_buffer_util();
    var Limiter = require_limiter();
    var { kStatusCode, NOOP } = require_constants();
    var FastBuffer = Buffer[Symbol.species];
    var TRAILER = Buffer.from([0, 0, 255, 255]);
    var kPerMessageDeflate = /* @__PURE__ */ Symbol("permessage-deflate");
    var kTotalLength = /* @__PURE__ */ Symbol("total-length");
    var kCallback = /* @__PURE__ */ Symbol("callback");
    var kBuffers = /* @__PURE__ */ Symbol("buffers");
    var windowBitsRegex = /^(?:[89]|1[0-5])$/;
    var zlibLimiter;
    var PerMessageDeflate2 = class {
      /**
       * Creates a PerMessageDeflate instance.
       *
       * @param {Object} [options] Configuration options
       * @param {(Boolean|Number)} [options.clientMaxWindowBits] Advertise support
       *     for, or request, a custom client window size
       * @param {Boolean} [options.clientNoContextTakeover=false] Advertise/
       *     acknowledge disabling of client context takeover
       * @param {Number} [options.concurrencyLimit=10] The number of concurrent
       *     calls to zlib
       * @param {Boolean} [options.isServer=false] Create the instance in either
       *     server or client mode
       * @param {Number} [options.maxPayload=0] The maximum allowed message length
       * @param {(Boolean|Number)} [options.serverMaxWindowBits] Request/confirm the
       *     use of a custom server window size
       * @param {Boolean} [options.serverNoContextTakeover=false] Request/accept
       *     disabling of server context takeover
       * @param {Number} [options.threshold=1024] Size (in bytes) below which
       *     messages should not be compressed if context takeover is disabled
       * @param {Object} [options.zlibDeflateOptions] Options to pass to zlib on
       *     deflate
       * @param {Object} [options.zlibInflateOptions] Options to pass to zlib on
       *     inflate
       */
      constructor(options) {
        this._options = options || {};
        this._threshold = this._options.threshold !== void 0 ? this._options.threshold : 1024;
        this._maxPayload = this._options.maxPayload | 0;
        this._isServer = !!this._options.isServer;
        this._deflate = null;
        this._inflate = null;
        this.params = null;
        if (!zlibLimiter) {
          const concurrency = this._options.concurrencyLimit !== void 0 ? this._options.concurrencyLimit : 10;
          zlibLimiter = new Limiter(concurrency);
        }
      }
      /**
       * @type {String}
       */
      static get extensionName() {
        return "permessage-deflate";
      }
      /**
       * Create an extension negotiation offer.
       *
       * @return {Object} Extension parameters
       * @public
       */
      offer() {
        const params = {};
        if (this._options.serverNoContextTakeover) {
          params.server_no_context_takeover = true;
        }
        if (this._options.clientNoContextTakeover) {
          params.client_no_context_takeover = true;
        }
        if (this._options.serverMaxWindowBits) {
          params.server_max_window_bits = this._options.serverMaxWindowBits;
        }
        if (this._options.clientMaxWindowBits) {
          params.client_max_window_bits = this._options.clientMaxWindowBits;
        } else if (this._options.clientMaxWindowBits == null) {
          params.client_max_window_bits = true;
        }
        return params;
      }
      /**
       * Accept an extension negotiation offer/response.
       *
       * @param {Array} configurations The extension negotiation offers/response
       * @return {Object} Accepted configuration
       * @public
       */
      accept(configurations) {
        configurations = this.normalizeParams(configurations);
        this.params = this._isServer ? this.acceptAsServer(configurations) : this.acceptAsClient(configurations);
        return this.params;
      }
      /**
       * Releases all resources used by the extension.
       *
       * @public
       */
      cleanup() {
        if (this._inflate) {
          this._inflate.close();
          this._inflate = null;
        }
        if (this._deflate) {
          const callback = this._deflate[kCallback];
          this._deflate.close();
          this._deflate = null;
          if (callback) {
            callback(
              new Error(
                "The deflate stream was closed while data was being processed"
              )
            );
          }
        }
      }
      /**
       *  Accept an extension negotiation offer.
       *
       * @param {Array} offers The extension negotiation offers
       * @return {Object} Accepted configuration
       * @private
       */
      acceptAsServer(offers) {
        const opts = this._options;
        const accepted = offers.find((params) => {
          if (opts.serverNoContextTakeover === false && params.server_no_context_takeover || params.server_max_window_bits && (opts.serverMaxWindowBits === false || typeof opts.serverMaxWindowBits === "number" && opts.serverMaxWindowBits > params.server_max_window_bits) || typeof opts.clientMaxWindowBits === "number" && (typeof params.client_max_window_bits === "number" ? opts.clientMaxWindowBits > params.client_max_window_bits : !params.client_max_window_bits)) {
            return false;
          }
          return true;
        });
        if (!accepted) {
          throw new Error("None of the extension offers can be accepted");
        }
        if (opts.serverNoContextTakeover) {
          accepted.server_no_context_takeover = true;
        }
        if (opts.clientNoContextTakeover) {
          accepted.client_no_context_takeover = true;
        }
        if (typeof opts.serverMaxWindowBits === "number") {
          accepted.server_max_window_bits = opts.serverMaxWindowBits;
        }
        if (typeof opts.clientMaxWindowBits === "number") {
          accepted.client_max_window_bits = opts.clientMaxWindowBits;
        } else if (accepted.client_max_window_bits === true || opts.clientMaxWindowBits === false) {
          delete accepted.client_max_window_bits;
        }
        return accepted;
      }
      /**
       * Accept the extension negotiation response.
       *
       * @param {Array} response The extension negotiation response
       * @return {Object} Accepted configuration
       * @private
       */
      acceptAsClient(response) {
        if (response.length > 1) {
          throw new Error("Multiple extension negotiation responses");
        }
        const params = response[0];
        if (!params.client_no_context_takeover) {
          if (this._options.clientNoContextTakeover) {
            params.client_no_context_takeover = true;
          }
        } else if (this._options.clientNoContextTakeover === false) {
          throw new Error('Unexpected parameter "client_no_context_takeover"');
        }
        if (this._options.serverNoContextTakeover && !params.server_no_context_takeover) {
          throw new Error('Missing parameter "server_no_context_takeover"');
        }
        if (!params.client_max_window_bits) {
          if (typeof this._options.clientMaxWindowBits === "number") {
            params.client_max_window_bits = this._options.clientMaxWindowBits;
          }
        } else if (this._options.clientMaxWindowBits === false || typeof this._options.clientMaxWindowBits === "number" && params.client_max_window_bits > this._options.clientMaxWindowBits) {
          throw new Error(
            'Unexpected or invalid parameter "client_max_window_bits"'
          );
        }
        if (typeof this._options.serverMaxWindowBits === "number" && (!params.server_max_window_bits || params.server_max_window_bits > this._options.serverMaxWindowBits)) {
          throw new Error('Missing or invalid parameter "server_max_window_bits"');
        }
        return params;
      }
      /**
       * Normalize parameters.
       *
       * @param {Array} configurations The extension negotiation offers/response
       * @return {Array} The offers/response with normalized parameters
       * @private
       */
      normalizeParams(configurations) {
        configurations.forEach((params) => {
          Object.keys(params).forEach((key) => {
            let value = params[key];
            if (value.length > 1) {
              throw new Error(`Parameter "${key}" must have only a single value`);
            }
            value = value[0];
            if (key === "client_max_window_bits") {
              if (value !== true) {
                if (!windowBitsRegex.test(value)) {
                  throw new TypeError(
                    `Invalid value for parameter "${key}": ${value}`
                  );
                }
                value = +value;
              } else if (!this._isServer) {
                throw new TypeError(
                  `Invalid value for parameter "${key}": ${value}`
                );
              }
            } else if (key === "server_max_window_bits") {
              if (!windowBitsRegex.test(value)) {
                throw new TypeError(
                  `Invalid value for parameter "${key}": ${value}`
                );
              }
              value = +value;
            } else if (key === "client_no_context_takeover" || key === "server_no_context_takeover") {
              if (value !== true) {
                throw new TypeError(
                  `Invalid value for parameter "${key}": ${value}`
                );
              }
            } else {
              throw new Error(`Unknown parameter "${key}"`);
            }
            params[key] = value;
          });
        });
        return configurations;
      }
      /**
       * Decompress data. Concurrency limited.
       *
       * @param {Buffer} data Compressed data
       * @param {Boolean} fin Specifies whether or not this is the last fragment
       * @param {Function} callback Callback
       * @public
       */
      decompress(data, fin, callback) {
        zlibLimiter.add((done) => {
          this._decompress(data, fin, (err, result) => {
            done();
            callback(err, result);
          });
        });
      }
      /**
       * Compress data. Concurrency limited.
       *
       * @param {(Buffer|String)} data Data to compress
       * @param {Boolean} fin Specifies whether or not this is the last fragment
       * @param {Function} callback Callback
       * @public
       */
      compress(data, fin, callback) {
        zlibLimiter.add((done) => {
          this._compress(data, fin, (err, result) => {
            done();
            callback(err, result);
          });
        });
      }
      /**
       * Decompress data.
       *
       * @param {Buffer} data Compressed data
       * @param {Boolean} fin Specifies whether or not this is the last fragment
       * @param {Function} callback Callback
       * @private
       */
      _decompress(data, fin, callback) {
        const endpoint = this._isServer ? "client" : "server";
        if (!this._inflate) {
          const key = `${endpoint}_max_window_bits`;
          const windowBits = typeof this.params[key] !== "number" ? zlib.Z_DEFAULT_WINDOWBITS : this.params[key];
          this._inflate = zlib.createInflateRaw({
            ...this._options.zlibInflateOptions,
            windowBits
          });
          this._inflate[kPerMessageDeflate] = this;
          this._inflate[kTotalLength] = 0;
          this._inflate[kBuffers] = [];
          this._inflate.on("error", inflateOnError);
          this._inflate.on("data", inflateOnData);
        }
        this._inflate[kCallback] = callback;
        this._inflate.write(data);
        if (fin) this._inflate.write(TRAILER);
        this._inflate.flush(() => {
          if (!this._inflate) {
            return;
          }
          const concat = fin ? bufferUtil.concat : bufferUtil.concatSlow;
          const data2 = concat(this._inflate[kBuffers], this._inflate[kTotalLength]);
          if (this._inflate._readableState.endEmitted) {
            this._inflate.close();
            this._inflate = null;
          } else {
            this._inflate[kTotalLength] = 0;
            this._inflate[kBuffers] = [];
            if (fin && this.params[`${endpoint}_no_context_takeover`]) {
              this._inflate.reset();
            }
          }
          callback(null, data2);
        });
      }
      /**
       * Compress data.
       *
       * @param {(Buffer|String)} data Data to compress
       * @param {Boolean} fin Specifies whether or not this is the last fragment
       * @param {Function} callback Callback
       * @private
       */
      _compress(data, fin, callback) {
        const endpoint = this._isServer ? "server" : "client";
        if (!this._deflate) {
          const key = `${endpoint}_max_window_bits`;
          const windowBits = typeof this.params[key] !== "number" ? zlib.Z_DEFAULT_WINDOWBITS : this.params[key];
          this._deflate = zlib.createDeflateRaw({
            ...this._options.zlibDeflateOptions,
            windowBits
          });
          this._deflate[kTotalLength] = 0;
          this._deflate[kBuffers] = [];
          this._deflate.on("data", deflateOnData);
        }
        this._deflate[kCallback] = callback;
        this._deflate.write(data);
        this._deflate.flush(zlib.Z_SYNC_FLUSH, () => {
          if (!this._deflate) {
            return;
          }
          let data2 = bufferUtil.concat(
            this._deflate[kBuffers],
            this._deflate[kTotalLength]
          );
          if (fin) {
            data2 = new FastBuffer(data2.buffer, data2.byteOffset, data2.length - 4);
          }
          this._deflate[kCallback] = null;
          this._deflate[kTotalLength] = 0;
          this._deflate[kBuffers] = [];
          if (fin && this.params[`${endpoint}_no_context_takeover`]) {
            this._deflate.reset();
          }
          callback(null, data2);
        });
      }
    };
    module2.exports = PerMessageDeflate2;
    function deflateOnData(chunk) {
      this[kBuffers].push(chunk);
      this[kTotalLength] += chunk.length;
    }
    function inflateOnData(chunk) {
      this[kTotalLength] += chunk.length;
      if (this[kPerMessageDeflate]._maxPayload < 1 || this[kTotalLength] <= this[kPerMessageDeflate]._maxPayload) {
        this[kBuffers].push(chunk);
        return;
      }
      this.removeListener("data", inflateOnData);
      this.removeListener("error", inflateOnError);
      this.on("error", NOOP);
      this.close();
      this[kPerMessageDeflate]._inflate = null;
      const err = new RangeError("Max payload size exceeded");
      err.code = "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH";
      err[kStatusCode] = 1009;
      this[kCallback](err);
    }
    function inflateOnError(err) {
      this[kPerMessageDeflate]._inflate = null;
      err[kStatusCode] = 1007;
      this[kCallback](err);
    }
  }
});

// node_modules/ws/lib/validation.js
var require_validation = __commonJS({
  "node_modules/ws/lib/validation.js"(exports2, module2) {
    "use strict";
    var { isUtf8 } = require("buffer");
    var { hasBlob } = require_constants();
    var tokenChars = [
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      // 0 - 15
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      // 16 - 31
      0,
      1,
      0,
      1,
      1,
      1,
      1,
      1,
      0,
      0,
      1,
      1,
      0,
      1,
      1,
      0,
      // 32 - 47
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      0,
      0,
      0,
      0,
      0,
      0,
      // 48 - 63
      0,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      // 64 - 79
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      0,
      0,
      0,
      1,
      1,
      // 80 - 95
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      // 96 - 111
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      0,
      1,
      0,
      1,
      0
      // 112 - 127
    ];
    function isValidStatusCode(code) {
      return code >= 1e3 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006 || code >= 3e3 && code <= 4999;
    }
    function _isValidUTF8(buf) {
      const len = buf.length;
      let i = 0;
      while (i < len) {
        if ((buf[i] & 128) === 0) {
          i++;
        } else if ((buf[i] & 224) === 192) {
          if (i + 1 === len || (buf[i + 1] & 192) !== 128 || (buf[i] & 254) === 192) {
            return false;
          }
          i += 2;
        } else if ((buf[i] & 240) === 224) {
          if (i + 2 >= len || (buf[i + 1] & 192) !== 128 || (buf[i + 2] & 192) !== 128 || buf[i] === 224 && (buf[i + 1] & 224) === 128 || // Overlong
          buf[i] === 237 && (buf[i + 1] & 224) === 160) {
            return false;
          }
          i += 3;
        } else if ((buf[i] & 248) === 240) {
          if (i + 3 >= len || (buf[i + 1] & 192) !== 128 || (buf[i + 2] & 192) !== 128 || (buf[i + 3] & 192) !== 128 || buf[i] === 240 && (buf[i + 1] & 240) === 128 || // Overlong
          buf[i] === 244 && buf[i + 1] > 143 || buf[i] > 244) {
            return false;
          }
          i += 4;
        } else {
          return false;
        }
      }
      return true;
    }
    function isBlob(value) {
      return hasBlob && typeof value === "object" && typeof value.arrayBuffer === "function" && typeof value.type === "string" && typeof value.stream === "function" && (value[Symbol.toStringTag] === "Blob" || value[Symbol.toStringTag] === "File");
    }
    module2.exports = {
      isBlob,
      isValidStatusCode,
      isValidUTF8: _isValidUTF8,
      tokenChars
    };
    if (isUtf8) {
      module2.exports.isValidUTF8 = function(buf) {
        return buf.length < 24 ? _isValidUTF8(buf) : isUtf8(buf);
      };
    } else if (!process.env.WS_NO_UTF_8_VALIDATE) {
      try {
        const isValidUTF8 = require("utf-8-validate");
        module2.exports.isValidUTF8 = function(buf) {
          return buf.length < 32 ? _isValidUTF8(buf) : isValidUTF8(buf);
        };
      } catch (e) {
      }
    }
  }
});

// node_modules/ws/lib/receiver.js
var require_receiver = __commonJS({
  "node_modules/ws/lib/receiver.js"(exports2, module2) {
    "use strict";
    var { Writable } = require("stream");
    var PerMessageDeflate2 = require_permessage_deflate();
    var {
      BINARY_TYPES,
      EMPTY_BUFFER,
      kStatusCode,
      kWebSocket
    } = require_constants();
    var { concat, toArrayBuffer, unmask } = require_buffer_util();
    var { isValidStatusCode, isValidUTF8 } = require_validation();
    var FastBuffer = Buffer[Symbol.species];
    var GET_INFO = 0;
    var GET_PAYLOAD_LENGTH_16 = 1;
    var GET_PAYLOAD_LENGTH_64 = 2;
    var GET_MASK = 3;
    var GET_DATA = 4;
    var INFLATING = 5;
    var DEFER_EVENT = 6;
    var Receiver2 = class extends Writable {
      /**
       * Creates a Receiver instance.
       *
       * @param {Object} [options] Options object
       * @param {Boolean} [options.allowSynchronousEvents=true] Specifies whether
       *     any of the `'message'`, `'ping'`, and `'pong'` events can be emitted
       *     multiple times in the same tick
       * @param {String} [options.binaryType=nodebuffer] The type for binary data
       * @param {Object} [options.extensions] An object containing the negotiated
       *     extensions
       * @param {Boolean} [options.isServer=false] Specifies whether to operate in
       *     client or server mode
       * @param {Number} [options.maxBufferedChunks=0] The maximum number of
       *     buffered data chunks
       * @param {Number} [options.maxFragments=0] The maximum number of message
       *     fragments
       * @param {Number} [options.maxPayload=0] The maximum allowed message length
       * @param {Boolean} [options.skipUTF8Validation=false] Specifies whether or
       *     not to skip UTF-8 validation for text and close messages
       */
      constructor(options = {}) {
        super();
        this._allowSynchronousEvents = options.allowSynchronousEvents !== void 0 ? options.allowSynchronousEvents : true;
        this._binaryType = options.binaryType || BINARY_TYPES[0];
        this._extensions = options.extensions || {};
        this._isServer = !!options.isServer;
        this._maxBufferedChunks = options.maxBufferedChunks | 0;
        this._maxFragments = options.maxFragments | 0;
        this._maxPayload = options.maxPayload | 0;
        this._skipUTF8Validation = !!options.skipUTF8Validation;
        this[kWebSocket] = void 0;
        this._bufferedBytes = 0;
        this._buffers = [];
        this._headIndex = 0;
        this._compressed = false;
        this._payloadLength = 0;
        this._mask = void 0;
        this._fragmented = 0;
        this._masked = false;
        this._fin = false;
        this._opcode = 0;
        this._totalPayloadLength = 0;
        this._messageLength = 0;
        this._numFragments = 0;
        this._fragments = [];
        this._errored = false;
        this._loop = false;
        this._state = GET_INFO;
      }
      /**
       * Implements `Writable.prototype._write()`.
       *
       * @param {Buffer} chunk The chunk of data to write
       * @param {String} encoding The character encoding of `chunk`
       * @param {Function} cb Callback
       * @private
       */
      _write(chunk, encoding, cb) {
        if (this._errored || this._opcode === 8 && this._state === GET_INFO) {
          cb();
          return;
        }
        if (this._maxBufferedChunks > 0 && this._buffers.length >= this._maxBufferedChunks) {
          cb(
            this.createError(
              RangeError,
              "Too many buffered chunks",
              false,
              1008,
              "WS_ERR_TOO_MANY_BUFFERED_PARTS"
            )
          );
          return;
        }
        this._bufferedBytes += chunk.length;
        this._buffers.push(chunk);
        this.startLoop(cb);
      }
      /**
       * Consumes `n` bytes from the buffered data.
       *
       * @param {Number} n The number of bytes to consume
       * @return {Buffer} The consumed bytes
       * @private
       */
      consume(n) {
        this._bufferedBytes -= n;
        const head = this._buffers[this._headIndex];
        if (n === head.length) {
          this._headIndex++;
          if (!this._fin && !this._compressed && this._state === GET_DATA && head.length !== head.buffer.byteLength) {
            const dst2 = Buffer.allocUnsafeSlow(n);
            dst2.set(head);
            return dst2;
          }
          return head;
        }
        if (n < head.length) {
          this._buffers[this._headIndex] = new FastBuffer(
            head.buffer,
            head.byteOffset + n,
            head.length - n
          );
          if (!this._fin && !this._compressed && this._state === GET_DATA) {
            const dst2 = Buffer.allocUnsafeSlow(n);
            dst2.set(new Uint8Array(head.buffer, head.byteOffset, n));
            return dst2;
          }
          return new FastBuffer(head.buffer, head.byteOffset, n);
        }
        let dst;
        if (!this._fin && !this._compressed && this._state === GET_DATA) {
          dst = Buffer.allocUnsafeSlow(n);
        } else {
          dst = Buffer.allocUnsafe(n);
        }
        do {
          const buf = this._buffers[this._headIndex];
          const offset = dst.length - n;
          if (n >= buf.length) {
            dst.set(buf, offset);
            this._headIndex++;
          } else {
            dst.set(new Uint8Array(buf.buffer, buf.byteOffset, n), offset);
            this._buffers[this._headIndex] = new FastBuffer(
              buf.buffer,
              buf.byteOffset + n,
              buf.length - n
            );
          }
          n -= buf.length;
        } while (n > 0);
        return dst;
      }
      /**
       * Flushes already consumed buffers.
       *
       * @private
       */
      flushConsumedBuffers() {
        if (this._headIndex === 0) return;
        this._buffers.splice(0, this._headIndex);
        this._headIndex = 0;
      }
      /**
       * Starts the parsing loop.
       *
       * @param {Function} cb Callback
       * @private
       */
      startLoop(cb) {
        this._loop = true;
        do {
          switch (this._state) {
            case GET_INFO:
              this.getInfo(cb);
              break;
            case GET_PAYLOAD_LENGTH_16:
              this.getPayloadLength16(cb);
              break;
            case GET_PAYLOAD_LENGTH_64:
              this.getPayloadLength64(cb);
              break;
            case GET_MASK:
              this.getMask();
              break;
            case GET_DATA:
              this.getData(cb);
              break;
            case INFLATING:
            case DEFER_EVENT:
              this.flushConsumedBuffers();
              this._loop = false;
              return;
          }
        } while (this._loop);
        this.flushConsumedBuffers();
        if (!this._errored) cb();
      }
      /**
       * Reads the first two bytes of a frame.
       *
       * @param {Function} cb Callback
       * @private
       */
      getInfo(cb) {
        if (this._bufferedBytes < 2) {
          this._loop = false;
          return;
        }
        let buf = this._buffers[this._headIndex];
        if (buf.length > 2) {
          this._bufferedBytes -= 2;
          this._buffers[this._headIndex] = new FastBuffer(
            buf.buffer,
            buf.byteOffset + 2,
            buf.length - 2
          );
        } else {
          buf = this.consume(2);
        }
        if ((buf[0] & 48) !== 0) {
          const error = this.createError(
            RangeError,
            "RSV2 and RSV3 must be clear",
            true,
            1002,
            "WS_ERR_UNEXPECTED_RSV_2_3"
          );
          cb(error);
          return;
        }
        const compressed = (buf[0] & 64) === 64;
        if (compressed && !this._extensions[PerMessageDeflate2.extensionName]) {
          const error = this.createError(
            RangeError,
            "RSV1 must be clear",
            true,
            1002,
            "WS_ERR_UNEXPECTED_RSV_1"
          );
          cb(error);
          return;
        }
        this._fin = (buf[0] & 128) === 128;
        this._opcode = buf[0] & 15;
        this._payloadLength = buf[1] & 127;
        if (this._opcode === 0) {
          if (compressed) {
            const error = this.createError(
              RangeError,
              "RSV1 must be clear",
              true,
              1002,
              "WS_ERR_UNEXPECTED_RSV_1"
            );
            cb(error);
            return;
          }
          if (!this._fragmented) {
            const error = this.createError(
              RangeError,
              "invalid opcode 0",
              true,
              1002,
              "WS_ERR_INVALID_OPCODE"
            );
            cb(error);
            return;
          }
          this._opcode = this._fragmented;
        } else if (this._opcode === 1 || this._opcode === 2) {
          if (this._fragmented) {
            const error = this.createError(
              RangeError,
              `invalid opcode ${this._opcode}`,
              true,
              1002,
              "WS_ERR_INVALID_OPCODE"
            );
            cb(error);
            return;
          }
          this._compressed = compressed;
        } else if (this._opcode > 7 && this._opcode < 11) {
          if (!this._fin) {
            const error = this.createError(
              RangeError,
              "FIN must be set",
              true,
              1002,
              "WS_ERR_EXPECTED_FIN"
            );
            cb(error);
            return;
          }
          if (compressed) {
            const error = this.createError(
              RangeError,
              "RSV1 must be clear",
              true,
              1002,
              "WS_ERR_UNEXPECTED_RSV_1"
            );
            cb(error);
            return;
          }
          if (this._payloadLength > 125 || this._opcode === 8 && this._payloadLength === 1) {
            const error = this.createError(
              RangeError,
              `invalid payload length ${this._payloadLength}`,
              true,
              1002,
              "WS_ERR_INVALID_CONTROL_PAYLOAD_LENGTH"
            );
            cb(error);
            return;
          }
        } else {
          const error = this.createError(
            RangeError,
            `invalid opcode ${this._opcode}`,
            true,
            1002,
            "WS_ERR_INVALID_OPCODE"
          );
          cb(error);
          return;
        }
        if (!this._fin && !this._fragmented) this._fragmented = this._opcode;
        this._masked = (buf[1] & 128) === 128;
        if (this._isServer) {
          if (!this._masked) {
            const error = this.createError(
              RangeError,
              "MASK must be set",
              true,
              1002,
              "WS_ERR_EXPECTED_MASK"
            );
            cb(error);
            return;
          }
        } else if (this._masked) {
          const error = this.createError(
            RangeError,
            "MASK must be clear",
            true,
            1002,
            "WS_ERR_UNEXPECTED_MASK"
          );
          cb(error);
          return;
        }
        if (this._payloadLength === 126) this._state = GET_PAYLOAD_LENGTH_16;
        else if (this._payloadLength === 127) this._state = GET_PAYLOAD_LENGTH_64;
        else this.haveLength(cb);
      }
      /**
       * Gets extended payload length (7+16).
       *
       * @param {Function} cb Callback
       * @private
       */
      getPayloadLength16(cb) {
        if (this._bufferedBytes < 2) {
          this._loop = false;
          return;
        }
        this._payloadLength = this.consume(2).readUInt16BE(0);
        this.haveLength(cb);
      }
      /**
       * Gets extended payload length (7+64).
       *
       * @param {Function} cb Callback
       * @private
       */
      getPayloadLength64(cb) {
        if (this._bufferedBytes < 8) {
          this._loop = false;
          return;
        }
        const buf = this.consume(8);
        const num = buf.readUInt32BE(0);
        if (num > Math.pow(2, 53 - 32) - 1) {
          const error = this.createError(
            RangeError,
            "Unsupported WebSocket frame: payload length > 2^53 - 1",
            false,
            1009,
            "WS_ERR_UNSUPPORTED_DATA_PAYLOAD_LENGTH"
          );
          cb(error);
          return;
        }
        this._payloadLength = num * Math.pow(2, 32) + buf.readUInt32BE(4);
        this.haveLength(cb);
      }
      /**
       * Payload length has been read.
       *
       * @param {Function} cb Callback
       * @private
       */
      haveLength(cb) {
        if (this._payloadLength && this._opcode < 8) {
          this._totalPayloadLength += this._payloadLength;
          if (this._totalPayloadLength > this._maxPayload && this._maxPayload > 0) {
            const error = this.createError(
              RangeError,
              "Max payload size exceeded",
              false,
              1009,
              "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH"
            );
            cb(error);
            return;
          }
        }
        if (this._masked) this._state = GET_MASK;
        else this._state = GET_DATA;
      }
      /**
       * Reads mask bytes.
       *
       * @private
       */
      getMask() {
        if (this._bufferedBytes < 4) {
          this._loop = false;
          return;
        }
        this._mask = this.consume(4);
        this._state = GET_DATA;
      }
      /**
       * Reads data bytes.
       *
       * @param {Function} cb Callback
       * @private
       */
      getData(cb) {
        let data = EMPTY_BUFFER;
        if (this._payloadLength) {
          if (this._bufferedBytes < this._payloadLength) {
            this._loop = false;
            return;
          }
          data = this.consume(this._payloadLength);
          if (this._masked && (this._mask[0] | this._mask[1] | this._mask[2] | this._mask[3]) !== 0) {
            unmask(data, this._mask);
          }
        }
        this._mask = void 0;
        if (this._opcode > 7) {
          this.controlMessage(data, cb);
          return;
        }
        if (this._maxFragments > 0 && ++this._numFragments > this._maxFragments) {
          const error = this.createError(
            RangeError,
            "Too many message fragments",
            false,
            1008,
            "WS_ERR_TOO_MANY_BUFFERED_PARTS"
          );
          cb(error);
          return;
        }
        if (this._compressed) {
          this._state = INFLATING;
          this.decompress(data, cb);
          return;
        }
        if (data.length) {
          this._messageLength = this._totalPayloadLength;
          this._fragments.push(data);
        }
        this.dataMessage(cb);
      }
      /**
       * Decompresses data.
       *
       * @param {Buffer} data Compressed data
       * @param {Function} cb Callback
       * @private
       */
      decompress(data, cb) {
        const perMessageDeflate = this._extensions[PerMessageDeflate2.extensionName];
        perMessageDeflate.decompress(data, this._fin, (err, buf) => {
          if (err) return cb(err);
          if (buf.length) {
            this._messageLength += buf.length;
            if (this._messageLength > this._maxPayload && this._maxPayload > 0) {
              const error = this.createError(
                RangeError,
                "Max payload size exceeded",
                false,
                1009,
                "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH"
              );
              cb(error);
              return;
            }
            this._fragments.push(buf);
          }
          this.dataMessage(cb);
          if (this._state === GET_INFO) this.startLoop(cb);
        });
      }
      /**
       * Handles a data message.
       *
       * @param {Function} cb Callback
       * @private
       */
      dataMessage(cb) {
        if (!this._fin) {
          this._state = GET_INFO;
          return;
        }
        const messageLength = this._messageLength;
        const fragments = this._fragments;
        this._totalPayloadLength = 0;
        this._messageLength = 0;
        this._fragmented = 0;
        this._numFragments = 0;
        this._fragments = [];
        if (this._opcode === 2) {
          let data;
          if (this._binaryType === "nodebuffer") {
            data = concat(fragments, messageLength);
          } else if (this._binaryType === "arraybuffer") {
            data = toArrayBuffer(concat(fragments, messageLength));
          } else if (this._binaryType === "blob") {
            data = new Blob(fragments);
          } else {
            data = fragments;
          }
          if (this._allowSynchronousEvents) {
            this.emit("message", data, true);
            this._state = GET_INFO;
          } else {
            this._state = DEFER_EVENT;
            setImmediate(() => {
              this.emit("message", data, true);
              this._state = GET_INFO;
              this.startLoop(cb);
            });
          }
        } else {
          const buf = concat(fragments, messageLength);
          if (!this._skipUTF8Validation && !isValidUTF8(buf)) {
            const error = this.createError(
              Error,
              "invalid UTF-8 sequence",
              true,
              1007,
              "WS_ERR_INVALID_UTF8"
            );
            cb(error);
            return;
          }
          if (this._state === INFLATING || this._allowSynchronousEvents) {
            this.emit("message", buf, false);
            this._state = GET_INFO;
          } else {
            this._state = DEFER_EVENT;
            setImmediate(() => {
              this.emit("message", buf, false);
              this._state = GET_INFO;
              this.startLoop(cb);
            });
          }
        }
      }
      /**
       * Handles a control message.
       *
       * @param {Buffer} data Data to handle
       * @return {(Error|RangeError|undefined)} A possible error
       * @private
       */
      controlMessage(data, cb) {
        if (this._opcode === 8) {
          if (data.length === 0) {
            this._loop = false;
            this.emit("conclude", 1005, EMPTY_BUFFER);
            this.end();
          } else {
            const code = data.readUInt16BE(0);
            if (!isValidStatusCode(code)) {
              const error = this.createError(
                RangeError,
                `invalid status code ${code}`,
                true,
                1002,
                "WS_ERR_INVALID_CLOSE_CODE"
              );
              cb(error);
              return;
            }
            const buf = new FastBuffer(
              data.buffer,
              data.byteOffset + 2,
              data.length - 2
            );
            if (!this._skipUTF8Validation && !isValidUTF8(buf)) {
              const error = this.createError(
                Error,
                "invalid UTF-8 sequence",
                true,
                1007,
                "WS_ERR_INVALID_UTF8"
              );
              cb(error);
              return;
            }
            this._loop = false;
            this.emit("conclude", code, buf);
            this.end();
          }
          this._state = GET_INFO;
          return;
        }
        if (this._allowSynchronousEvents) {
          this.emit(this._opcode === 9 ? "ping" : "pong", data);
          this._state = GET_INFO;
        } else {
          this._state = DEFER_EVENT;
          setImmediate(() => {
            this.emit(this._opcode === 9 ? "ping" : "pong", data);
            this._state = GET_INFO;
            this.startLoop(cb);
          });
        }
      }
      /**
       * Builds an error object.
       *
       * @param {function(new:Error|RangeError)} ErrorCtor The error constructor
       * @param {String} message The error message
       * @param {Boolean} prefix Specifies whether or not to add a default prefix to
       *     `message`
       * @param {Number} statusCode The status code
       * @param {String} errorCode The exposed error code
       * @return {(Error|RangeError)} The error
       * @private
       */
      createError(ErrorCtor, message, prefix, statusCode, errorCode) {
        this._loop = false;
        this._errored = true;
        const err = new ErrorCtor(
          prefix ? `Invalid WebSocket frame: ${message}` : message
        );
        Error.captureStackTrace(err, this.createError);
        err.code = errorCode;
        err[kStatusCode] = statusCode;
        return err;
      }
    };
    module2.exports = Receiver2;
  }
});

// node_modules/ws/lib/sender.js
var require_sender = __commonJS({
  "node_modules/ws/lib/sender.js"(exports2, module2) {
    "use strict";
    var { Duplex } = require("stream");
    var { randomFillSync } = require("crypto");
    var {
      types: { isUint8Array }
    } = require("util");
    var PerMessageDeflate2 = require_permessage_deflate();
    var { EMPTY_BUFFER, kWebSocket, NOOP } = require_constants();
    var { isBlob, isValidStatusCode } = require_validation();
    var { mask: applyMask, toBuffer } = require_buffer_util();
    var kByteLength = /* @__PURE__ */ Symbol("kByteLength");
    var maskBuffer = Buffer.alloc(4);
    var RANDOM_POOL_SIZE = 8 * 1024;
    var randomPool;
    var randomPoolPointer = RANDOM_POOL_SIZE;
    var DEFAULT = 0;
    var DEFLATING = 1;
    var GET_BLOB_DATA = 2;
    var Sender2 = class _Sender {
      /**
       * Creates a Sender instance.
       *
       * @param {Duplex} socket The connection socket
       * @param {Object} [extensions] An object containing the negotiated extensions
       * @param {Function} [generateMask] The function used to generate the masking
       *     key
       */
      constructor(socket, extensions, generateMask) {
        this._extensions = extensions || {};
        if (generateMask) {
          this._generateMask = generateMask;
          this._maskBuffer = Buffer.alloc(4);
        }
        this._socket = socket;
        this._firstFragment = true;
        this._compress = false;
        this._bufferedBytes = 0;
        this._queue = [];
        this._state = DEFAULT;
        this.onerror = NOOP;
        this[kWebSocket] = void 0;
      }
      /**
       * Frames a piece of data according to the HyBi WebSocket protocol.
       *
       * @param {(Buffer|String)} data The data to frame
       * @param {Object} options Options object
       * @param {Boolean} [options.fin=false] Specifies whether or not to set the
       *     FIN bit
       * @param {Function} [options.generateMask] The function used to generate the
       *     masking key
       * @param {Boolean} [options.mask=false] Specifies whether or not to mask
       *     `data`
       * @param {Buffer} [options.maskBuffer] The buffer used to store the masking
       *     key
       * @param {Number} options.opcode The opcode
       * @param {Boolean} [options.readOnly=false] Specifies whether `data` can be
       *     modified
       * @param {Boolean} [options.rsv1=false] Specifies whether or not to set the
       *     RSV1 bit
       * @return {(Buffer|String)[]} The framed data
       * @public
       */
      static frame(data, options) {
        let mask;
        let merge = false;
        let offset = 2;
        let skipMasking = false;
        if (options.mask) {
          mask = options.maskBuffer || maskBuffer;
          if (options.generateMask) {
            options.generateMask(mask);
          } else {
            if (randomPoolPointer === RANDOM_POOL_SIZE) {
              if (randomPool === void 0) {
                randomPool = Buffer.alloc(RANDOM_POOL_SIZE);
              }
              randomFillSync(randomPool, 0, RANDOM_POOL_SIZE);
              randomPoolPointer = 0;
            }
            mask[0] = randomPool[randomPoolPointer++];
            mask[1] = randomPool[randomPoolPointer++];
            mask[2] = randomPool[randomPoolPointer++];
            mask[3] = randomPool[randomPoolPointer++];
          }
          skipMasking = (mask[0] | mask[1] | mask[2] | mask[3]) === 0;
          offset = 6;
        }
        let dataLength;
        if (typeof data === "string") {
          if ((!options.mask || skipMasking) && options[kByteLength] !== void 0) {
            dataLength = options[kByteLength];
          } else {
            data = Buffer.from(data);
            dataLength = data.length;
          }
        } else {
          dataLength = data.length;
          merge = options.mask && options.readOnly && !skipMasking;
        }
        let payloadLength = dataLength;
        if (dataLength >= 65536) {
          offset += 8;
          payloadLength = 127;
        } else if (dataLength > 125) {
          offset += 2;
          payloadLength = 126;
        }
        const target = Buffer.allocUnsafe(merge ? dataLength + offset : offset);
        target[0] = options.fin ? options.opcode | 128 : options.opcode;
        if (options.rsv1) target[0] |= 64;
        target[1] = payloadLength;
        if (payloadLength === 126) {
          target.writeUInt16BE(dataLength, 2);
        } else if (payloadLength === 127) {
          target[2] = target[3] = 0;
          target.writeUIntBE(dataLength, 4, 6);
        }
        if (!options.mask) {
          return dataLength ? [target, data] : [target];
        }
        target[1] |= 128;
        target[offset - 4] = mask[0];
        target[offset - 3] = mask[1];
        target[offset - 2] = mask[2];
        target[offset - 1] = mask[3];
        if (!dataLength) return [target];
        if (skipMasking) return [target, data];
        if (merge) {
          applyMask(data, mask, target, offset, dataLength);
          return [target];
        }
        applyMask(data, mask, data, 0, dataLength);
        return [target, data];
      }
      /**
       * Sends a close message to the other peer.
       *
       * @param {Number} [code] The status code component of the body
       * @param {(String|Buffer)} [data] The message component of the body
       * @param {Boolean} [mask=false] Specifies whether or not to mask the message
       * @param {Function} [cb] Callback
       * @public
       */
      close(code, data, mask, cb) {
        let buf;
        if (code === void 0) {
          buf = EMPTY_BUFFER;
        } else if (typeof code !== "number" || !isValidStatusCode(code)) {
          throw new TypeError("First argument must be a valid error code number");
        } else if (data === void 0 || !data.length) {
          buf = Buffer.allocUnsafe(2);
          buf.writeUInt16BE(code, 0);
        } else {
          const length = Buffer.byteLength(data);
          if (length > 123) {
            throw new RangeError("The message must not be greater than 123 bytes");
          }
          buf = Buffer.allocUnsafe(2 + length);
          buf.writeUInt16BE(code, 0);
          if (typeof data === "string") {
            buf.write(data, 2);
          } else if (isUint8Array(data)) {
            buf.set(data, 2);
          } else {
            throw new TypeError("Second argument must be a string or a Uint8Array");
          }
        }
        const options = {
          [kByteLength]: buf.length,
          fin: true,
          generateMask: this._generateMask,
          mask,
          maskBuffer: this._maskBuffer,
          opcode: 8,
          readOnly: false,
          rsv1: false
        };
        if (this._state !== DEFAULT) {
          this.enqueue([this.dispatch, buf, false, options, cb]);
        } else {
          this.sendFrame(_Sender.frame(buf, options), cb);
        }
      }
      /**
       * Sends a ping message to the other peer.
       *
       * @param {*} data The message to send
       * @param {Boolean} [mask=false] Specifies whether or not to mask `data`
       * @param {Function} [cb] Callback
       * @public
       */
      ping(data, mask, cb) {
        let byteLength;
        let readOnly;
        if (typeof data === "string") {
          byteLength = Buffer.byteLength(data);
          readOnly = false;
        } else if (isBlob(data)) {
          byteLength = data.size;
          readOnly = false;
        } else {
          data = toBuffer(data);
          byteLength = data.length;
          readOnly = toBuffer.readOnly;
        }
        if (byteLength > 125) {
          throw new RangeError("The data size must not be greater than 125 bytes");
        }
        const options = {
          [kByteLength]: byteLength,
          fin: true,
          generateMask: this._generateMask,
          mask,
          maskBuffer: this._maskBuffer,
          opcode: 9,
          readOnly,
          rsv1: false
        };
        if (isBlob(data)) {
          if (this._state !== DEFAULT) {
            this.enqueue([this.getBlobData, data, false, options, cb]);
          } else {
            this.getBlobData(data, false, options, cb);
          }
        } else if (this._state !== DEFAULT) {
          this.enqueue([this.dispatch, data, false, options, cb]);
        } else {
          this.sendFrame(_Sender.frame(data, options), cb);
        }
      }
      /**
       * Sends a pong message to the other peer.
       *
       * @param {*} data The message to send
       * @param {Boolean} [mask=false] Specifies whether or not to mask `data`
       * @param {Function} [cb] Callback
       * @public
       */
      pong(data, mask, cb) {
        let byteLength;
        let readOnly;
        if (typeof data === "string") {
          byteLength = Buffer.byteLength(data);
          readOnly = false;
        } else if (isBlob(data)) {
          byteLength = data.size;
          readOnly = false;
        } else {
          data = toBuffer(data);
          byteLength = data.length;
          readOnly = toBuffer.readOnly;
        }
        if (byteLength > 125) {
          throw new RangeError("The data size must not be greater than 125 bytes");
        }
        const options = {
          [kByteLength]: byteLength,
          fin: true,
          generateMask: this._generateMask,
          mask,
          maskBuffer: this._maskBuffer,
          opcode: 10,
          readOnly,
          rsv1: false
        };
        if (isBlob(data)) {
          if (this._state !== DEFAULT) {
            this.enqueue([this.getBlobData, data, false, options, cb]);
          } else {
            this.getBlobData(data, false, options, cb);
          }
        } else if (this._state !== DEFAULT) {
          this.enqueue([this.dispatch, data, false, options, cb]);
        } else {
          this.sendFrame(_Sender.frame(data, options), cb);
        }
      }
      /**
       * Sends a data message to the other peer.
       *
       * @param {*} data The message to send
       * @param {Object} options Options object
       * @param {Boolean} [options.binary=false] Specifies whether `data` is binary
       *     or text
       * @param {Boolean} [options.compress=false] Specifies whether or not to
       *     compress `data`
       * @param {Boolean} [options.fin=false] Specifies whether the fragment is the
       *     last one
       * @param {Boolean} [options.mask=false] Specifies whether or not to mask
       *     `data`
       * @param {Function} [cb] Callback
       * @public
       */
      send(data, options, cb) {
        const perMessageDeflate = this._extensions[PerMessageDeflate2.extensionName];
        let opcode = options.binary ? 2 : 1;
        let rsv1 = options.compress;
        let byteLength;
        let readOnly;
        if (typeof data === "string") {
          byteLength = Buffer.byteLength(data);
          readOnly = false;
        } else if (isBlob(data)) {
          byteLength = data.size;
          readOnly = false;
        } else {
          data = toBuffer(data);
          byteLength = data.length;
          readOnly = toBuffer.readOnly;
        }
        if (this._firstFragment) {
          this._firstFragment = false;
          if (rsv1 && perMessageDeflate && perMessageDeflate.params[perMessageDeflate._isServer ? "server_no_context_takeover" : "client_no_context_takeover"]) {
            rsv1 = byteLength >= perMessageDeflate._threshold;
          }
          this._compress = rsv1;
        } else {
          rsv1 = false;
          opcode = 0;
        }
        if (options.fin) this._firstFragment = true;
        const opts = {
          [kByteLength]: byteLength,
          fin: options.fin,
          generateMask: this._generateMask,
          mask: options.mask,
          maskBuffer: this._maskBuffer,
          opcode,
          readOnly,
          rsv1
        };
        if (isBlob(data)) {
          if (this._state !== DEFAULT) {
            this.enqueue([this.getBlobData, data, this._compress, opts, cb]);
          } else {
            this.getBlobData(data, this._compress, opts, cb);
          }
        } else if (this._state !== DEFAULT) {
          this.enqueue([this.dispatch, data, this._compress, opts, cb]);
        } else {
          this.dispatch(data, this._compress, opts, cb);
        }
      }
      /**
       * Gets the contents of a blob as binary data.
       *
       * @param {Blob} blob The blob
       * @param {Boolean} [compress=false] Specifies whether or not to compress
       *     the data
       * @param {Object} options Options object
       * @param {Boolean} [options.fin=false] Specifies whether or not to set the
       *     FIN bit
       * @param {Function} [options.generateMask] The function used to generate the
       *     masking key
       * @param {Boolean} [options.mask=false] Specifies whether or not to mask
       *     `data`
       * @param {Buffer} [options.maskBuffer] The buffer used to store the masking
       *     key
       * @param {Number} options.opcode The opcode
       * @param {Boolean} [options.readOnly=false] Specifies whether `data` can be
       *     modified
       * @param {Boolean} [options.rsv1=false] Specifies whether or not to set the
       *     RSV1 bit
       * @param {Function} [cb] Callback
       * @private
       */
      getBlobData(blob, compress, options, cb) {
        this._bufferedBytes += options[kByteLength];
        this._state = GET_BLOB_DATA;
        blob.arrayBuffer().then((arrayBuffer) => {
          if (this._socket.destroyed) {
            const err = new Error(
              "The socket was closed while the blob was being read"
            );
            process.nextTick(callCallbacks, this, err, cb);
            return;
          }
          this._bufferedBytes -= options[kByteLength];
          const data = toBuffer(arrayBuffer);
          if (!compress) {
            this._state = DEFAULT;
            this.sendFrame(_Sender.frame(data, options), cb);
            this.dequeue();
          } else {
            this.dispatch(data, compress, options, cb);
          }
        }).catch((err) => {
          process.nextTick(onError, this, err, cb);
        });
      }
      /**
       * Dispatches a message.
       *
       * @param {(Buffer|String)} data The message to send
       * @param {Boolean} [compress=false] Specifies whether or not to compress
       *     `data`
       * @param {Object} options Options object
       * @param {Boolean} [options.fin=false] Specifies whether or not to set the
       *     FIN bit
       * @param {Function} [options.generateMask] The function used to generate the
       *     masking key
       * @param {Boolean} [options.mask=false] Specifies whether or not to mask
       *     `data`
       * @param {Buffer} [options.maskBuffer] The buffer used to store the masking
       *     key
       * @param {Number} options.opcode The opcode
       * @param {Boolean} [options.readOnly=false] Specifies whether `data` can be
       *     modified
       * @param {Boolean} [options.rsv1=false] Specifies whether or not to set the
       *     RSV1 bit
       * @param {Function} [cb] Callback
       * @private
       */
      dispatch(data, compress, options, cb) {
        if (!compress) {
          this.sendFrame(_Sender.frame(data, options), cb);
          return;
        }
        const perMessageDeflate = this._extensions[PerMessageDeflate2.extensionName];
        this._bufferedBytes += options[kByteLength];
        this._state = DEFLATING;
        perMessageDeflate.compress(data, options.fin, (_, buf) => {
          if (this._socket.destroyed) {
            const err = new Error(
              "The socket was closed while data was being compressed"
            );
            callCallbacks(this, err, cb);
            return;
          }
          this._bufferedBytes -= options[kByteLength];
          this._state = DEFAULT;
          options.readOnly = false;
          this.sendFrame(_Sender.frame(buf, options), cb);
          this.dequeue();
        });
      }
      /**
       * Executes queued send operations.
       *
       * @private
       */
      dequeue() {
        while (this._state === DEFAULT && this._queue.length) {
          const params = this._queue.shift();
          this._bufferedBytes -= params[3][kByteLength];
          Reflect.apply(params[0], this, params.slice(1));
        }
      }
      /**
       * Enqueues a send operation.
       *
       * @param {Array} params Send operation parameters.
       * @private
       */
      enqueue(params) {
        this._bufferedBytes += params[3][kByteLength];
        this._queue.push(params);
      }
      /**
       * Sends a frame.
       *
       * @param {(Buffer | String)[]} list The frame to send
       * @param {Function} [cb] Callback
       * @private
       */
      sendFrame(list, cb) {
        if (list.length === 2) {
          this._socket.cork();
          this._socket.write(list[0]);
          this._socket.write(list[1], cb);
          this._socket.uncork();
        } else {
          this._socket.write(list[0], cb);
        }
      }
    };
    module2.exports = Sender2;
    function callCallbacks(sender, err, cb) {
      if (typeof cb === "function") cb(err);
      for (let i = 0; i < sender._queue.length; i++) {
        const params = sender._queue[i];
        const callback = params[params.length - 1];
        if (typeof callback === "function") callback(err);
      }
    }
    function onError(sender, err, cb) {
      callCallbacks(sender, err, cb);
      sender.onerror(err);
    }
  }
});

// node_modules/ws/lib/event-target.js
var require_event_target = __commonJS({
  "node_modules/ws/lib/event-target.js"(exports2, module2) {
    "use strict";
    var { kForOnEventAttribute, kListener } = require_constants();
    var kCode = /* @__PURE__ */ Symbol("kCode");
    var kData = /* @__PURE__ */ Symbol("kData");
    var kError = /* @__PURE__ */ Symbol("kError");
    var kMessage = /* @__PURE__ */ Symbol("kMessage");
    var kReason = /* @__PURE__ */ Symbol("kReason");
    var kTarget = /* @__PURE__ */ Symbol("kTarget");
    var kType = /* @__PURE__ */ Symbol("kType");
    var kWasClean = /* @__PURE__ */ Symbol("kWasClean");
    var Event = class {
      /**
       * Create a new `Event`.
       *
       * @param {String} type The name of the event
       * @throws {TypeError} If the `type` argument is not specified
       */
      constructor(type) {
        this[kTarget] = null;
        this[kType] = type;
      }
      /**
       * @type {*}
       */
      get target() {
        return this[kTarget];
      }
      /**
       * @type {String}
       */
      get type() {
        return this[kType];
      }
    };
    Object.defineProperty(Event.prototype, "target", { enumerable: true });
    Object.defineProperty(Event.prototype, "type", { enumerable: true });
    var CloseEvent = class extends Event {
      /**
       * Create a new `CloseEvent`.
       *
       * @param {String} type The name of the event
       * @param {Object} [options] A dictionary object that allows for setting
       *     attributes via object members of the same name
       * @param {Number} [options.code=0] The status code explaining why the
       *     connection was closed
       * @param {String} [options.reason=''] A human-readable string explaining why
       *     the connection was closed
       * @param {Boolean} [options.wasClean=false] Indicates whether or not the
       *     connection was cleanly closed
       */
      constructor(type, options = {}) {
        super(type);
        this[kCode] = options.code === void 0 ? 0 : options.code;
        this[kReason] = options.reason === void 0 ? "" : options.reason;
        this[kWasClean] = options.wasClean === void 0 ? false : options.wasClean;
      }
      /**
       * @type {Number}
       */
      get code() {
        return this[kCode];
      }
      /**
       * @type {String}
       */
      get reason() {
        return this[kReason];
      }
      /**
       * @type {Boolean}
       */
      get wasClean() {
        return this[kWasClean];
      }
    };
    Object.defineProperty(CloseEvent.prototype, "code", { enumerable: true });
    Object.defineProperty(CloseEvent.prototype, "reason", { enumerable: true });
    Object.defineProperty(CloseEvent.prototype, "wasClean", { enumerable: true });
    var ErrorEvent = class extends Event {
      /**
       * Create a new `ErrorEvent`.
       *
       * @param {String} type The name of the event
       * @param {Object} [options] A dictionary object that allows for setting
       *     attributes via object members of the same name
       * @param {*} [options.error=null] The error that generated this event
       * @param {String} [options.message=''] The error message
       */
      constructor(type, options = {}) {
        super(type);
        this[kError] = options.error === void 0 ? null : options.error;
        this[kMessage] = options.message === void 0 ? "" : options.message;
      }
      /**
       * @type {*}
       */
      get error() {
        return this[kError];
      }
      /**
       * @type {String}
       */
      get message() {
        return this[kMessage];
      }
    };
    Object.defineProperty(ErrorEvent.prototype, "error", { enumerable: true });
    Object.defineProperty(ErrorEvent.prototype, "message", { enumerable: true });
    var MessageEvent = class extends Event {
      /**
       * Create a new `MessageEvent`.
       *
       * @param {String} type The name of the event
       * @param {Object} [options] A dictionary object that allows for setting
       *     attributes via object members of the same name
       * @param {*} [options.data=null] The message content
       */
      constructor(type, options = {}) {
        super(type);
        this[kData] = options.data === void 0 ? null : options.data;
      }
      /**
       * @type {*}
       */
      get data() {
        return this[kData];
      }
    };
    Object.defineProperty(MessageEvent.prototype, "data", { enumerable: true });
    var EventTarget = {
      /**
       * Register an event listener.
       *
       * @param {String} type A string representing the event type to listen for
       * @param {(Function|Object)} handler The listener to add
       * @param {Object} [options] An options object specifies characteristics about
       *     the event listener
       * @param {Boolean} [options.once=false] A `Boolean` indicating that the
       *     listener should be invoked at most once after being added. If `true`,
       *     the listener would be automatically removed when invoked.
       * @public
       */
      addEventListener(type, handler, options = {}) {
        for (const listener of this.listeners(type)) {
          if (!options[kForOnEventAttribute] && listener[kListener] === handler && !listener[kForOnEventAttribute]) {
            return;
          }
        }
        let wrapper;
        if (type === "message") {
          wrapper = function onMessage(data, isBinary) {
            const event = new MessageEvent("message", {
              data: isBinary ? data : data.toString()
            });
            event[kTarget] = this;
            callListener(handler, this, event);
          };
        } else if (type === "close") {
          wrapper = function onClose(code, message) {
            const event = new CloseEvent("close", {
              code,
              reason: message.toString(),
              wasClean: this._closeFrameReceived && this._closeFrameSent
            });
            event[kTarget] = this;
            callListener(handler, this, event);
          };
        } else if (type === "error") {
          wrapper = function onError(error) {
            const event = new ErrorEvent("error", {
              error,
              message: error.message
            });
            event[kTarget] = this;
            callListener(handler, this, event);
          };
        } else if (type === "open") {
          wrapper = function onOpen() {
            const event = new Event("open");
            event[kTarget] = this;
            callListener(handler, this, event);
          };
        } else {
          return;
        }
        wrapper[kForOnEventAttribute] = !!options[kForOnEventAttribute];
        wrapper[kListener] = handler;
        if (options.once) {
          this.once(type, wrapper);
        } else {
          this.on(type, wrapper);
        }
      },
      /**
       * Remove an event listener.
       *
       * @param {String} type A string representing the event type to remove
       * @param {(Function|Object)} handler The listener to remove
       * @public
       */
      removeEventListener(type, handler) {
        for (const listener of this.listeners(type)) {
          if (listener[kListener] === handler && !listener[kForOnEventAttribute]) {
            this.removeListener(type, listener);
            break;
          }
        }
      }
    };
    module2.exports = {
      CloseEvent,
      ErrorEvent,
      Event,
      EventTarget,
      MessageEvent
    };
    function callListener(listener, thisArg, event) {
      if (typeof listener === "object" && listener.handleEvent) {
        listener.handleEvent.call(listener, event);
      } else {
        listener.call(thisArg, event);
      }
    }
  }
});

// node_modules/ws/lib/extension.js
var require_extension = __commonJS({
  "node_modules/ws/lib/extension.js"(exports2, module2) {
    "use strict";
    var { tokenChars } = require_validation();
    function push(dest, name, elem) {
      if (dest[name] === void 0) dest[name] = [elem];
      else dest[name].push(elem);
    }
    function parse(header) {
      const offers = /* @__PURE__ */ Object.create(null);
      let params = /* @__PURE__ */ Object.create(null);
      let mustUnescape = false;
      let isEscaping = false;
      let inQuotes = false;
      let extensionName;
      let paramName;
      let start = -1;
      let code = -1;
      let end = -1;
      let i = 0;
      for (; i < header.length; i++) {
        code = header.charCodeAt(i);
        if (extensionName === void 0) {
          if (end === -1 && tokenChars[code] === 1) {
            if (start === -1) start = i;
          } else if (i !== 0 && (code === 32 || code === 9)) {
            if (end === -1 && start !== -1) end = i;
          } else if (code === 59 || code === 44) {
            if (start === -1) {
              throw new SyntaxError(`Unexpected character at index ${i}`);
            }
            if (end === -1) end = i;
            const name = header.slice(start, end);
            if (code === 44) {
              push(offers, name, params);
              params = /* @__PURE__ */ Object.create(null);
            } else {
              extensionName = name;
            }
            start = end = -1;
          } else {
            throw new SyntaxError(`Unexpected character at index ${i}`);
          }
        } else if (paramName === void 0) {
          if (end === -1 && tokenChars[code] === 1) {
            if (start === -1) start = i;
          } else if (code === 32 || code === 9) {
            if (end === -1 && start !== -1) end = i;
          } else if (code === 59 || code === 44) {
            if (start === -1) {
              throw new SyntaxError(`Unexpected character at index ${i}`);
            }
            if (end === -1) end = i;
            push(params, header.slice(start, end), true);
            if (code === 44) {
              push(offers, extensionName, params);
              params = /* @__PURE__ */ Object.create(null);
              extensionName = void 0;
            }
            start = end = -1;
          } else if (code === 61 && start !== -1 && end === -1) {
            paramName = header.slice(start, i);
            start = end = -1;
          } else {
            throw new SyntaxError(`Unexpected character at index ${i}`);
          }
        } else {
          if (isEscaping) {
            if (tokenChars[code] !== 1) {
              throw new SyntaxError(`Unexpected character at index ${i}`);
            }
            if (start === -1) start = i;
            else if (!mustUnescape) mustUnescape = true;
            isEscaping = false;
          } else if (inQuotes) {
            if (tokenChars[code] === 1) {
              if (start === -1) start = i;
            } else if (code === 34 && start !== -1) {
              inQuotes = false;
              end = i;
            } else if (code === 92) {
              isEscaping = true;
            } else {
              throw new SyntaxError(`Unexpected character at index ${i}`);
            }
          } else if (code === 34 && header.charCodeAt(i - 1) === 61) {
            inQuotes = true;
          } else if (end === -1 && tokenChars[code] === 1) {
            if (start === -1) start = i;
          } else if (start !== -1 && (code === 32 || code === 9)) {
            if (end === -1) end = i;
          } else if (code === 59 || code === 44) {
            if (start === -1) {
              throw new SyntaxError(`Unexpected character at index ${i}`);
            }
            if (end === -1) end = i;
            let value = header.slice(start, end);
            if (mustUnescape) {
              value = value.replace(/\\/g, "");
              mustUnescape = false;
            }
            push(params, paramName, value);
            if (code === 44) {
              push(offers, extensionName, params);
              params = /* @__PURE__ */ Object.create(null);
              extensionName = void 0;
            }
            paramName = void 0;
            start = end = -1;
          } else {
            throw new SyntaxError(`Unexpected character at index ${i}`);
          }
        }
      }
      if (start === -1 || inQuotes || code === 32 || code === 9) {
        throw new SyntaxError("Unexpected end of input");
      }
      if (end === -1) end = i;
      const token = header.slice(start, end);
      if (extensionName === void 0) {
        push(offers, token, params);
      } else {
        if (paramName === void 0) {
          push(params, token, true);
        } else if (mustUnescape) {
          push(params, paramName, token.replace(/\\/g, ""));
        } else {
          push(params, paramName, token);
        }
        push(offers, extensionName, params);
      }
      return offers;
    }
    function format(extensions) {
      return Object.keys(extensions).map((extension2) => {
        let configurations = extensions[extension2];
        if (!Array.isArray(configurations)) configurations = [configurations];
        return configurations.map((params) => {
          return [extension2].concat(
            Object.keys(params).map((k) => {
              let values = params[k];
              if (!Array.isArray(values)) values = [values];
              return values.map((v) => v === true ? k : `${k}=${v}`).join("; ");
            })
          ).join("; ");
        }).join(", ");
      }).join(", ");
    }
    module2.exports = { format, parse };
  }
});

// node_modules/ws/lib/websocket.js
var require_websocket = __commonJS({
  "node_modules/ws/lib/websocket.js"(exports2, module2) {
    "use strict";
    var EventEmitter = require("events");
    var https = require("https");
    var http2 = require("http");
    var net3 = require("net");
    var querystring = require("querystring");
    var tls = require("tls");
    var { randomBytes: randomBytes2, createHash } = require("crypto");
    var { Duplex, Readable } = require("stream");
    var { URL: URL2 } = require("url");
    var PerMessageDeflate2 = require_permessage_deflate();
    var Receiver2 = require_receiver();
    var Sender2 = require_sender();
    var { isBlob } = require_validation();
    var {
      BINARY_TYPES,
      CLOSE_TIMEOUT,
      EMPTY_BUFFER,
      GUID,
      kForOnEventAttribute,
      kListener,
      kStatusCode,
      kWebSocket,
      NOOP
    } = require_constants();
    var {
      EventTarget: { addEventListener, removeEventListener }
    } = require_event_target();
    var { format, parse } = require_extension();
    var { toBuffer } = require_buffer_util();
    var kAborted = /* @__PURE__ */ Symbol("kAborted");
    var protocolVersions = [8, 13];
    var readyStates = ["CONNECTING", "OPEN", "CLOSING", "CLOSED"];
    var subprotocolRegex = /^[!#$%&'*+\-.0-9A-Z^_`|a-z~]+$/;
    var WebSocket2 = class _WebSocket extends EventEmitter {
      /**
       * Create a new `WebSocket`.
       *
       * @param {(String|URL)} address The URL to which to connect
       * @param {(String|String[])} [protocols] The subprotocols
       * @param {Object} [options] Connection options
       */
      constructor(address, protocols, options) {
        super();
        this._binaryType = BINARY_TYPES[0];
        this._closeCode = 1006;
        this._closeFrameReceived = false;
        this._closeFrameSent = false;
        this._closeMessage = EMPTY_BUFFER;
        this._closeTimer = null;
        this._errorEmitted = false;
        this._extensions = {};
        this._paused = false;
        this._protocol = "";
        this._readyState = _WebSocket.CONNECTING;
        this._receiver = null;
        this._sender = null;
        this._socket = null;
        if (address !== null) {
          this._bufferedAmount = 0;
          this._isServer = false;
          this._redirects = 0;
          if (protocols === void 0) {
            if (!options || options.protocols === void 0) {
              protocols = [];
            } else if (Array.isArray(options.protocols)) {
              protocols = options.protocols;
            } else {
              protocols = [options.protocols];
            }
          } else if (!Array.isArray(protocols)) {
            if (typeof protocols === "object" && protocols !== null) {
              options = protocols;
              if (options.protocols === void 0) {
                protocols = [];
              } else if (Array.isArray(options.protocols)) {
                protocols = options.protocols;
              } else {
                protocols = [options.protocols];
              }
            } else {
              protocols = [protocols];
            }
          }
          options = initAsClient(this, address, protocols, options);
        } else {
          this._isServer = true;
        }
        if (options.autoPong) {
          this._autoPong = true;
          this._autoPongComplete = () => autoPongComplete(this);
          this._pendingAutoPongs = 0;
          this._maxPendingAutoPongs = options.maxPendingAutoPongs | 0;
        }
        this._closeTimeout = options.closeTimeout;
      }
      /**
       * For historical reasons, the custom "nodebuffer" type is used by the default
       * instead of "blob".
       *
       * @type {String}
       */
      get binaryType() {
        return this._binaryType;
      }
      set binaryType(type) {
        if (!BINARY_TYPES.includes(type)) return;
        this._binaryType = type;
        if (this._receiver) this._receiver._binaryType = type;
      }
      /**
       * @type {Number}
       */
      get bufferedAmount() {
        if (!this._socket) return this._bufferedAmount;
        return this._socket._writableState.length + this._sender._bufferedBytes;
      }
      /**
       * @type {String}
       */
      get extensions() {
        return Object.keys(this._extensions).join();
      }
      /**
       * @type {Boolean}
       */
      get isPaused() {
        return this._paused;
      }
      /**
       * @type {Function}
       */
      /* istanbul ignore next */
      get onclose() {
        return null;
      }
      /**
       * @type {Function}
       */
      /* istanbul ignore next */
      get onerror() {
        return null;
      }
      /**
       * @type {Function}
       */
      /* istanbul ignore next */
      get onopen() {
        return null;
      }
      /**
       * @type {Function}
       */
      /* istanbul ignore next */
      get onmessage() {
        return null;
      }
      /**
       * @type {String}
       */
      get protocol() {
        return this._protocol;
      }
      /**
       * @type {Number}
       */
      get readyState() {
        return this._readyState;
      }
      /**
       * @type {String}
       */
      get url() {
        return this._url;
      }
      /**
       * Set up the socket and the internal resources.
       *
       * @param {Duplex} socket The network socket between the server and client
       * @param {Buffer} head The first packet of the upgraded stream
       * @param {Object} options Options object
       * @param {Boolean} [options.allowSynchronousEvents=false] Specifies whether
       *     any of the `'message'`, `'ping'`, and `'pong'` events can be emitted
       *     multiple times in the same tick
       * @param {Function} [options.generateMask] The function used to generate the
       *     masking key
       * @param {Number} [options.maxBufferedChunks=0] The maximum number of
       *     buffered data chunks
       * @param {Number} [options.maxFragments=0] The maximum number of message
       *     fragments
       * @param {Number} [options.maxPayload=0] The maximum allowed message size
       * @param {Boolean} [options.skipUTF8Validation=false] Specifies whether or
       *     not to skip UTF-8 validation for text and close messages
       * @private
       */
      setSocket(socket, head, options) {
        const receiver = new Receiver2({
          allowSynchronousEvents: options.allowSynchronousEvents,
          binaryType: this.binaryType,
          extensions: this._extensions,
          isServer: this._isServer,
          maxBufferedChunks: options.maxBufferedChunks,
          maxFragments: options.maxFragments,
          maxPayload: options.maxPayload,
          skipUTF8Validation: options.skipUTF8Validation
        });
        const sender = new Sender2(socket, this._extensions, options.generateMask);
        this._receiver = receiver;
        this._sender = sender;
        this._socket = socket;
        receiver[kWebSocket] = this;
        sender[kWebSocket] = this;
        socket[kWebSocket] = this;
        receiver.on("conclude", receiverOnConclude);
        receiver.on("drain", receiverOnDrain);
        receiver.on("error", receiverOnError);
        receiver.on("message", receiverOnMessage);
        receiver.on("ping", receiverOnPing);
        receiver.on("pong", receiverOnPong);
        sender.onerror = senderOnError;
        if (socket.setTimeout) socket.setTimeout(0);
        if (socket.setNoDelay) socket.setNoDelay();
        if (head.length > 0) socket.unshift(head);
        socket.on("close", socketOnClose);
        socket.on("data", socketOnData);
        socket.on("end", socketOnEnd);
        socket.on("error", socketOnError);
        this._readyState = _WebSocket.OPEN;
        this.emit("open");
      }
      /**
       * Emit the `'close'` event.
       *
       * @private
       */
      emitClose() {
        if (!this._socket) {
          this._readyState = _WebSocket.CLOSED;
          this.emit("close", this._closeCode, this._closeMessage);
          return;
        }
        if (this._extensions[PerMessageDeflate2.extensionName]) {
          this._extensions[PerMessageDeflate2.extensionName].cleanup();
        }
        this._receiver.removeAllListeners();
        this._readyState = _WebSocket.CLOSED;
        this.emit("close", this._closeCode, this._closeMessage);
      }
      /**
       * Start a closing handshake.
       *
       *          +----------+   +-----------+   +----------+
       *     - - -|ws.close()|-->|close frame|-->|ws.close()|- - -
       *    |     +----------+   +-----------+   +----------+     |
       *          +----------+   +-----------+         |
       * CLOSING  |ws.close()|<--|close frame|<--+-----+       CLOSING
       *          +----------+   +-----------+   |
       *    |           |                        |   +---+        |
       *                +------------------------+-->|fin| - - - -
       *    |         +---+                      |   +---+
       *     - - - - -|fin|<---------------------+
       *              +---+
       *
       * @param {Number} [code] Status code explaining why the connection is closing
       * @param {(String|Buffer)} [data] The reason why the connection is
       *     closing
       * @public
       */
      close(code, data) {
        if (this.readyState === _WebSocket.CLOSED) return;
        if (this.readyState === _WebSocket.CONNECTING) {
          const msg = "WebSocket was closed before the connection was established";
          abortHandshake(this, this._req, msg);
          return;
        }
        if (this.readyState === _WebSocket.CLOSING) {
          if (this._closeFrameSent && (this._closeFrameReceived || this._receiver._writableState.errorEmitted)) {
            this._socket.end();
          }
          return;
        }
        this._sender.close(code, data, !this._isServer, (err) => {
          if (err) return;
          this._closeFrameSent = true;
          if (this._closeFrameReceived || this._receiver._writableState.errorEmitted) {
            this._socket.end();
          }
        });
        this._readyState = _WebSocket.CLOSING;
        setCloseTimer(this);
      }
      /**
       * Pause the socket.
       *
       * @public
       */
      pause() {
        if (this.readyState === _WebSocket.CONNECTING || this.readyState === _WebSocket.CLOSED) {
          return;
        }
        this._paused = true;
        this._socket.pause();
      }
      /**
       * Send a ping.
       *
       * @param {*} [data] The data to send
       * @param {Boolean} [mask] Indicates whether or not to mask `data`
       * @param {Function} [cb] Callback which is executed when the ping is sent
       * @public
       */
      ping(data, mask, cb) {
        if (this.readyState === _WebSocket.CONNECTING) {
          throw new Error("WebSocket is not open: readyState 0 (CONNECTING)");
        }
        if (typeof data === "function") {
          cb = data;
          data = mask = void 0;
        } else if (typeof mask === "function") {
          cb = mask;
          mask = void 0;
        }
        if (typeof data === "number") data = data.toString();
        if (this.readyState !== _WebSocket.OPEN) {
          sendAfterClose(this, data, cb);
          return;
        }
        if (mask === void 0) mask = !this._isServer;
        this._sender.ping(data || EMPTY_BUFFER, mask, cb);
      }
      /**
       * Send a pong.
       *
       * @param {*} [data] The data to send
       * @param {Boolean} [mask] Indicates whether or not to mask `data`
       * @param {Function} [cb] Callback which is executed when the pong is sent
       * @public
       */
      pong(data, mask, cb) {
        if (this.readyState === _WebSocket.CONNECTING) {
          throw new Error("WebSocket is not open: readyState 0 (CONNECTING)");
        }
        if (typeof data === "function") {
          cb = data;
          data = mask = void 0;
        } else if (typeof mask === "function") {
          cb = mask;
          mask = void 0;
        }
        if (typeof data === "number") data = data.toString();
        if (this.readyState !== _WebSocket.OPEN) {
          sendAfterClose(this, data, cb);
          return;
        }
        if (mask === void 0) mask = !this._isServer;
        this._sender.pong(data || EMPTY_BUFFER, mask, cb);
      }
      /**
       * Resume the socket.
       *
       * @public
       */
      resume() {
        if (this.readyState === _WebSocket.CONNECTING || this.readyState === _WebSocket.CLOSED) {
          return;
        }
        this._paused = false;
        if (!this._receiver._writableState.needDrain) this._socket.resume();
      }
      /**
       * Send a data message.
       *
       * @param {*} data The message to send
       * @param {Object} [options] Options object
       * @param {Boolean} [options.binary] Specifies whether `data` is binary or
       *     text
       * @param {Boolean} [options.compress] Specifies whether or not to compress
       *     `data`
       * @param {Boolean} [options.fin=true] Specifies whether the fragment is the
       *     last one
       * @param {Boolean} [options.mask] Specifies whether or not to mask `data`
       * @param {Function} [cb] Callback which is executed when data is written out
       * @public
       */
      send(data, options, cb) {
        if (this.readyState === _WebSocket.CONNECTING) {
          throw new Error("WebSocket is not open: readyState 0 (CONNECTING)");
        }
        if (typeof options === "function") {
          cb = options;
          options = {};
        }
        if (typeof data === "number") data = data.toString();
        if (this.readyState !== _WebSocket.OPEN) {
          sendAfterClose(this, data, cb);
          return;
        }
        const opts = {
          binary: typeof data !== "string",
          mask: !this._isServer,
          compress: true,
          fin: true,
          ...options
        };
        if (!this._extensions[PerMessageDeflate2.extensionName]) {
          opts.compress = false;
        }
        this._sender.send(data || EMPTY_BUFFER, opts, cb);
      }
      /**
       * Forcibly close the connection.
       *
       * @public
       */
      terminate() {
        if (this.readyState === _WebSocket.CLOSED) return;
        if (this.readyState === _WebSocket.CONNECTING) {
          const msg = "WebSocket was closed before the connection was established";
          abortHandshake(this, this._req, msg);
          return;
        }
        if (this._socket) {
          this._readyState = _WebSocket.CLOSING;
          this._socket.destroy();
        }
      }
    };
    Object.defineProperty(WebSocket2, "CONNECTING", {
      enumerable: true,
      value: readyStates.indexOf("CONNECTING")
    });
    Object.defineProperty(WebSocket2.prototype, "CONNECTING", {
      enumerable: true,
      value: readyStates.indexOf("CONNECTING")
    });
    Object.defineProperty(WebSocket2, "OPEN", {
      enumerable: true,
      value: readyStates.indexOf("OPEN")
    });
    Object.defineProperty(WebSocket2.prototype, "OPEN", {
      enumerable: true,
      value: readyStates.indexOf("OPEN")
    });
    Object.defineProperty(WebSocket2, "CLOSING", {
      enumerable: true,
      value: readyStates.indexOf("CLOSING")
    });
    Object.defineProperty(WebSocket2.prototype, "CLOSING", {
      enumerable: true,
      value: readyStates.indexOf("CLOSING")
    });
    Object.defineProperty(WebSocket2, "CLOSED", {
      enumerable: true,
      value: readyStates.indexOf("CLOSED")
    });
    Object.defineProperty(WebSocket2.prototype, "CLOSED", {
      enumerable: true,
      value: readyStates.indexOf("CLOSED")
    });
    [
      "binaryType",
      "bufferedAmount",
      "extensions",
      "isPaused",
      "protocol",
      "readyState",
      "url"
    ].forEach((property) => {
      Object.defineProperty(WebSocket2.prototype, property, { enumerable: true });
    });
    ["open", "error", "close", "message"].forEach((method) => {
      Object.defineProperty(WebSocket2.prototype, `on${method}`, {
        enumerable: true,
        get() {
          for (const listener of this.listeners(method)) {
            if (listener[kForOnEventAttribute]) return listener[kListener];
          }
          return null;
        },
        set(handler) {
          for (const listener of this.listeners(method)) {
            if (listener[kForOnEventAttribute]) {
              this.removeListener(method, listener);
              break;
            }
          }
          if (typeof handler !== "function") return;
          this.addEventListener(method, handler, {
            [kForOnEventAttribute]: true
          });
        }
      });
    });
    WebSocket2.prototype.addEventListener = addEventListener;
    WebSocket2.prototype.removeEventListener = removeEventListener;
    module2.exports = WebSocket2;
    function initAsClient(websocket, address, protocols, options) {
      const opts = {
        allowSynchronousEvents: true,
        autoPong: true,
        closeTimeout: CLOSE_TIMEOUT,
        protocolVersion: protocolVersions[1],
        maxBufferedChunks: 256 * 1024,
        maxFragments: 16 * 1024,
        maxPayload: 100 * 1024 * 1024,
        maxPendingAutoPongs: 60,
        skipUTF8Validation: false,
        perMessageDeflate: true,
        followRedirects: false,
        maxRedirects: 10,
        ...options,
        socketPath: void 0,
        hostname: void 0,
        protocol: void 0,
        protocols: void 0,
        timeout: void 0,
        method: "GET",
        host: void 0,
        path: void 0,
        port: void 0
      };
      if (!protocolVersions.includes(opts.protocolVersion)) {
        throw new RangeError(
          `Unsupported protocol version: ${opts.protocolVersion} (supported versions: ${protocolVersions.join(", ")})`
        );
      }
      let parsedUrl;
      if (address instanceof URL2) {
        parsedUrl = address;
      } else {
        try {
          parsedUrl = new URL2(address);
        } catch {
          throw new SyntaxError(`Invalid URL: ${address}`);
        }
      }
      if (parsedUrl.protocol === "http:" || parsedUrl.protocol === "https:") {
        parsedUrl = new URL2(parsedUrl);
        parsedUrl.protocol = parsedUrl.protocol === "http:" ? "ws:" : "wss:";
      }
      websocket._url = parsedUrl.href;
      const isSecure = parsedUrl.protocol === "wss:";
      const isIpcUrl = parsedUrl.protocol === "ws+unix:";
      let invalidUrlMessage;
      if (parsedUrl.protocol !== "ws:" && !isSecure && !isIpcUrl) {
        invalidUrlMessage = `The URL's protocol must be one of "ws:", "wss:", "http:", "https:", or "ws+unix:"`;
      } else if (isIpcUrl && !parsedUrl.pathname) {
        invalidUrlMessage = "The URL's pathname is empty";
      } else if (parsedUrl.hash) {
        invalidUrlMessage = "The URL contains a fragment identifier";
      }
      if (invalidUrlMessage) {
        const err = new SyntaxError(invalidUrlMessage);
        if (websocket._redirects === 0) {
          throw err;
        } else {
          emitErrorAndClose(websocket, err);
          return;
        }
      }
      const defaultPort = isSecure ? 443 : 80;
      const key = randomBytes2(16).toString("base64");
      const request = isSecure ? https.request : http2.request;
      const protocolSet = /* @__PURE__ */ new Set();
      let perMessageDeflate;
      opts.createConnection = opts.createConnection || (isSecure ? tlsConnect : netConnect);
      opts.defaultPort = opts.defaultPort || defaultPort;
      opts.port = parsedUrl.port || defaultPort;
      opts.host = parsedUrl.hostname.startsWith("[") ? parsedUrl.hostname.slice(1, -1) : parsedUrl.hostname;
      opts.headers = {
        ...opts.headers,
        "Sec-WebSocket-Version": opts.protocolVersion,
        "Sec-WebSocket-Key": key,
        Connection: "Upgrade",
        Upgrade: "websocket"
      };
      opts.path = parsedUrl.pathname + parsedUrl.search;
      opts.timeout = opts.handshakeTimeout;
      if (opts.perMessageDeflate) {
        perMessageDeflate = new PerMessageDeflate2({
          ...opts.perMessageDeflate,
          isServer: false,
          maxPayload: opts.maxPayload
        });
        opts.headers["Sec-WebSocket-Extensions"] = format({
          [PerMessageDeflate2.extensionName]: perMessageDeflate.offer()
        });
      }
      if (protocols.length) {
        for (const protocol of protocols) {
          if (typeof protocol !== "string" || !subprotocolRegex.test(protocol) || protocolSet.has(protocol)) {
            throw new SyntaxError(
              "An invalid or duplicated subprotocol was specified"
            );
          }
          protocolSet.add(protocol);
        }
        opts.headers["Sec-WebSocket-Protocol"] = protocols.join(",");
      }
      if (opts.origin) {
        if (opts.protocolVersion < 13) {
          opts.headers["Sec-WebSocket-Origin"] = opts.origin;
        } else {
          opts.headers.Origin = opts.origin;
        }
      }
      if (parsedUrl.username || parsedUrl.password) {
        const username = querystring.unescape(parsedUrl.username);
        const password = querystring.unescape(parsedUrl.password);
        opts.auth = `${username}:${password}`;
      }
      if (isIpcUrl) {
        const i = opts.path.indexOf(":");
        if (i === -1) {
          opts.socketPath = opts.path;
          opts.path = "";
        } else {
          opts.socketPath = opts.path.slice(0, i);
          opts.path = opts.path.slice(i + 1);
        }
      }
      let req;
      if (opts.followRedirects) {
        if (websocket._redirects === 0) {
          websocket._originalIpc = isIpcUrl;
          websocket._originalSecure = isSecure;
          websocket._originalHostOrSocketPath = isIpcUrl ? opts.socketPath : parsedUrl.host;
          const headers = options && options.headers;
          options = { ...options, headers: {} };
          if (headers) {
            for (const [key2, value] of Object.entries(headers)) {
              options.headers[key2.toLowerCase()] = value;
            }
          }
        } else if (websocket.listenerCount("redirect") === 0) {
          const isSameHost = isIpcUrl ? websocket._originalIpc ? opts.socketPath === websocket._originalHostOrSocketPath : false : websocket._originalIpc ? false : parsedUrl.host === websocket._originalHostOrSocketPath;
          if (!isSameHost || websocket._originalSecure && !isSecure) {
            delete opts.headers.authorization;
            delete opts.headers.cookie;
            if (!isSameHost) delete opts.headers.host;
            opts.auth = void 0;
          }
        }
        if (opts.auth && !options.headers.authorization) {
          options.headers.authorization = "Basic " + Buffer.from(opts.auth).toString("base64");
        }
        try {
          req = websocket._req = request(opts);
        } catch (err) {
          if (websocket._redirects === 0) throw err;
          emitErrorAndClose(websocket, err);
          return;
        }
        if (websocket._redirects) {
          websocket.emit("redirect", websocket.url, req);
        }
      } else {
        req = websocket._req = request(opts);
      }
      if (opts.timeout) {
        req.on("timeout", () => {
          abortHandshake(websocket, req, "Opening handshake has timed out");
        });
      }
      req.on("error", (err) => {
        if (req === null || req[kAborted]) return;
        req = websocket._req = null;
        emitErrorAndClose(websocket, err);
      });
      req.on("information", (info) => {
        if (req[kAborted]) return;
        abortHandshake(
          websocket,
          req,
          `Unexpected server response: ${info.statusCode}`
        );
      });
      req.on("response", (res) => {
        if (req[kAborted]) return;
        const location = res.headers.location;
        const statusCode = res.statusCode;
        if (location && opts.followRedirects && statusCode >= 300 && statusCode < 400) {
          if (++websocket._redirects > opts.maxRedirects) {
            abortHandshake(websocket, req, "Maximum redirects exceeded");
            return;
          }
          req.abort();
          let addr;
          try {
            addr = new URL2(location, address);
          } catch (e) {
            const err = new SyntaxError(`Invalid URL: ${location}`);
            emitErrorAndClose(websocket, err);
            return;
          }
          initAsClient(websocket, addr, protocols, options);
        } else if (!websocket.emit("unexpected-response", req, res)) {
          abortHandshake(
            websocket,
            req,
            `Unexpected server response: ${res.statusCode}`
          );
        }
      });
      req.on("upgrade", (res, socket, head) => {
        if (req[kAborted]) return;
        websocket.emit("upgrade", res);
        if (websocket.readyState !== WebSocket2.CONNECTING) return;
        req = websocket._req = null;
        const upgrade = res.headers.upgrade;
        if (upgrade === void 0 || upgrade.toLowerCase() !== "websocket") {
          abortHandshake(websocket, socket, "Invalid Upgrade header");
          return;
        }
        const digest = createHash("sha1").update(key + GUID).digest("base64");
        if (res.headers["sec-websocket-accept"] !== digest) {
          abortHandshake(websocket, socket, "Invalid Sec-WebSocket-Accept header");
          return;
        }
        const serverProt = res.headers["sec-websocket-protocol"];
        let protError;
        if (serverProt !== void 0) {
          if (!protocolSet.size) {
            protError = "Server sent a subprotocol but none was requested";
          } else if (!protocolSet.has(serverProt)) {
            protError = "Server sent an invalid subprotocol";
          }
        } else if (protocolSet.size) {
          protError = "Server sent no subprotocol";
        }
        if (protError) {
          abortHandshake(websocket, socket, protError);
          return;
        }
        if (serverProt) websocket._protocol = serverProt;
        const secWebSocketExtensions = res.headers["sec-websocket-extensions"];
        if (secWebSocketExtensions !== void 0) {
          if (!perMessageDeflate) {
            const message = "Server sent a Sec-WebSocket-Extensions header but no extension was requested";
            abortHandshake(websocket, socket, message);
            return;
          }
          let extensions;
          try {
            extensions = parse(secWebSocketExtensions);
          } catch (err) {
            const message = "Invalid Sec-WebSocket-Extensions header";
            abortHandshake(websocket, socket, message);
            return;
          }
          const extensionNames = Object.keys(extensions);
          if (extensionNames.length !== 1 || extensionNames[0] !== PerMessageDeflate2.extensionName) {
            const message = "Server indicated an extension that was not requested";
            abortHandshake(websocket, socket, message);
            return;
          }
          try {
            perMessageDeflate.accept(extensions[PerMessageDeflate2.extensionName]);
          } catch (err) {
            const message = "Invalid Sec-WebSocket-Extensions header";
            abortHandshake(websocket, socket, message);
            return;
          }
          websocket._extensions[PerMessageDeflate2.extensionName] = perMessageDeflate;
        }
        websocket.setSocket(socket, head, {
          allowSynchronousEvents: opts.allowSynchronousEvents,
          generateMask: opts.generateMask,
          maxBufferedChunks: opts.maxBufferedChunks,
          maxFragments: opts.maxFragments,
          maxPayload: opts.maxPayload,
          skipUTF8Validation: opts.skipUTF8Validation
        });
      });
      if (opts.finishRequest) {
        opts.finishRequest(req, websocket);
      } else {
        req.end();
      }
      return opts;
    }
    function emitErrorAndClose(websocket, err) {
      websocket._readyState = WebSocket2.CLOSING;
      websocket._errorEmitted = true;
      websocket.emit("error", err);
      websocket.emitClose();
    }
    function netConnect(options) {
      options.path = options.socketPath;
      return net3.connect(options);
    }
    function tlsConnect(options) {
      options.path = void 0;
      if (!options.servername && options.servername !== "") {
        options.servername = net3.isIP(options.host) ? "" : options.host;
      }
      return tls.connect(options);
    }
    function abortHandshake(websocket, stream, message) {
      websocket._readyState = WebSocket2.CLOSING;
      const err = new Error(message);
      Error.captureStackTrace(err, abortHandshake);
      if (stream.setHeader) {
        stream[kAborted] = true;
        stream.abort();
        if (stream.socket && !stream.socket.destroyed) {
          stream.socket.destroy();
        }
        process.nextTick(emitErrorAndClose, websocket, err);
      } else {
        stream.destroy(err);
        stream.once("error", websocket.emit.bind(websocket, "error"));
        stream.once("close", websocket.emitClose.bind(websocket));
      }
    }
    function sendAfterClose(websocket, data, cb) {
      if (data) {
        const length = isBlob(data) ? data.size : toBuffer(data).length;
        if (websocket._socket) websocket._sender._bufferedBytes += length;
        else websocket._bufferedAmount += length;
      }
      if (cb) {
        const err = new Error(
          `WebSocket is not open: readyState ${websocket.readyState} (${readyStates[websocket.readyState]})`
        );
        process.nextTick(cb, err);
      }
    }
    function receiverOnConclude(code, reason) {
      const websocket = this[kWebSocket];
      websocket._closeFrameReceived = true;
      websocket._closeCode = code;
      if (reason.length === 0) {
        websocket._closeMessage = EMPTY_BUFFER;
      } else {
        websocket._closeMessage = Buffer.allocUnsafeSlow(reason.length);
        websocket._closeMessage.set(reason);
      }
      if (websocket._socket[kWebSocket] === void 0) return;
      websocket._socket.removeListener("data", socketOnData);
      process.nextTick(resume, websocket._socket);
      if (code === 1005) websocket.close();
      else websocket.close(code, reason);
    }
    function receiverOnDrain() {
      const websocket = this[kWebSocket];
      if (!websocket.isPaused) websocket._socket.resume();
    }
    function receiverOnError(err) {
      const websocket = this[kWebSocket];
      if (websocket._socket[kWebSocket] !== void 0) {
        websocket._socket.removeListener("data", socketOnData);
        process.nextTick(resume, websocket._socket);
        websocket.close(err[kStatusCode]);
      }
      if (!websocket._errorEmitted) {
        websocket._errorEmitted = true;
        websocket.emit("error", err);
      }
    }
    function receiverOnFinish() {
      this[kWebSocket].emitClose();
    }
    function receiverOnMessage(data, isBinary) {
      this[kWebSocket].emit("message", data, isBinary);
    }
    function receiverOnPing(data) {
      const websocket = this[kWebSocket];
      if (websocket._autoPong && websocket.readyState === WebSocket2.OPEN) {
        if (websocket._maxPendingAutoPongs > 0 && websocket._pendingAutoPongs >= websocket._maxPendingAutoPongs) {
          websocket.terminate();
        } else {
          websocket._pendingAutoPongs++;
          websocket.pong(data, !this._isServer, websocket._autoPongComplete);
        }
      }
      websocket.emit("ping", data);
    }
    function autoPongComplete(websocket) {
      websocket._pendingAutoPongs--;
    }
    function receiverOnPong(data) {
      this[kWebSocket].emit("pong", data);
    }
    function resume(stream) {
      stream.resume();
    }
    function senderOnError(err) {
      const websocket = this[kWebSocket];
      if (websocket.readyState === WebSocket2.CLOSED) return;
      if (websocket.readyState === WebSocket2.OPEN) {
        websocket._readyState = WebSocket2.CLOSING;
        setCloseTimer(websocket);
      }
      this._socket.end();
      if (!websocket._errorEmitted) {
        websocket._errorEmitted = true;
        websocket.emit("error", err);
      }
    }
    function setCloseTimer(websocket) {
      websocket._closeTimer = setTimeout(
        websocket._socket.destroy.bind(websocket._socket),
        websocket._closeTimeout
      );
    }
    function socketOnClose() {
      const websocket = this[kWebSocket];
      this.removeListener("close", socketOnClose);
      this.removeListener("data", socketOnData);
      this.removeListener("end", socketOnEnd);
      websocket._readyState = WebSocket2.CLOSING;
      if (!this._readableState.endEmitted && !websocket._closeFrameReceived && !websocket._receiver._writableState.errorEmitted && this._readableState.length !== 0) {
        const chunk = this.read(this._readableState.length);
        websocket._receiver.write(chunk);
      }
      websocket._receiver.end();
      this[kWebSocket] = void 0;
      clearTimeout(websocket._closeTimer);
      if (websocket._receiver._writableState.finished || websocket._receiver._writableState.errorEmitted) {
        websocket.emitClose();
      } else {
        websocket._receiver.on("error", receiverOnFinish);
        websocket._receiver.on("finish", receiverOnFinish);
      }
    }
    function socketOnData(chunk) {
      if (!this[kWebSocket]._receiver.write(chunk)) {
        this.pause();
      }
    }
    function socketOnEnd() {
      const websocket = this[kWebSocket];
      websocket._readyState = WebSocket2.CLOSING;
      websocket._receiver.end();
      this.end();
    }
    function socketOnError() {
      const websocket = this[kWebSocket];
      this.removeListener("error", socketOnError);
      this.on("error", NOOP);
      if (websocket) {
        websocket._readyState = WebSocket2.CLOSING;
        this.destroy();
      }
    }
  }
});

// node_modules/ws/lib/stream.js
var require_stream = __commonJS({
  "node_modules/ws/lib/stream.js"(exports2, module2) {
    "use strict";
    var WebSocket2 = require_websocket();
    var { Duplex } = require("stream");
    function emitClose(stream) {
      stream.emit("close");
    }
    function duplexOnEnd() {
      if (!this.destroyed && this._writableState.finished) {
        this.destroy();
      }
    }
    function duplexOnError(err) {
      this.removeListener("error", duplexOnError);
      this.destroy();
      if (this.listenerCount("error") === 0) {
        this.emit("error", err);
      }
    }
    function createWebSocketStream2(ws, options) {
      let terminateOnDestroy = true;
      const duplex = new Duplex({
        ...options,
        autoDestroy: false,
        emitClose: false,
        objectMode: false,
        writableObjectMode: false
      });
      ws.on("message", function message(msg, isBinary) {
        const data = !isBinary && duplex._readableState.objectMode ? msg.toString() : msg;
        if (!duplex.push(data)) ws.pause();
      });
      ws.once("error", function error(err) {
        if (duplex.destroyed) return;
        terminateOnDestroy = false;
        duplex.destroy(err);
      });
      ws.once("close", function close() {
        if (duplex.destroyed) return;
        duplex.push(null);
      });
      duplex._destroy = function(err, callback) {
        if (ws.readyState === ws.CLOSED) {
          callback(err);
          process.nextTick(emitClose, duplex);
          return;
        }
        let called = false;
        ws.once("error", function error(err2) {
          called = true;
          callback(err2);
        });
        ws.once("close", function close() {
          if (!called) callback(err);
          process.nextTick(emitClose, duplex);
        });
        if (terminateOnDestroy) ws.terminate();
      };
      duplex._final = function(callback) {
        if (ws.readyState === ws.CONNECTING) {
          ws.once("open", function open() {
            duplex._final(callback);
          });
          return;
        }
        if (ws._socket === null) return;
        if (ws._socket._writableState.finished) {
          callback();
          if (duplex._readableState.endEmitted) duplex.destroy();
        } else {
          ws._socket.once("finish", function finish() {
            callback();
          });
          ws.close();
        }
      };
      duplex._read = function() {
        if (ws.isPaused) ws.resume();
      };
      duplex._write = function(chunk, encoding, callback) {
        if (ws.readyState === ws.CONNECTING) {
          ws.once("open", function open() {
            duplex._write(chunk, encoding, callback);
          });
          return;
        }
        ws.send(chunk, callback);
      };
      duplex.on("end", duplexOnEnd);
      duplex.on("error", duplexOnError);
      return duplex;
    }
    module2.exports = createWebSocketStream2;
  }
});

// node_modules/ws/lib/subprotocol.js
var require_subprotocol = __commonJS({
  "node_modules/ws/lib/subprotocol.js"(exports2, module2) {
    "use strict";
    var { tokenChars } = require_validation();
    function parse(header) {
      const protocols = /* @__PURE__ */ new Set();
      let start = -1;
      let end = -1;
      let i = 0;
      for (i; i < header.length; i++) {
        const code = header.charCodeAt(i);
        if (end === -1 && tokenChars[code] === 1) {
          if (start === -1) start = i;
        } else if (i !== 0 && (code === 32 || code === 9)) {
          if (end === -1 && start !== -1) end = i;
        } else if (code === 44) {
          if (start === -1) {
            throw new SyntaxError(`Unexpected character at index ${i}`);
          }
          if (end === -1) end = i;
          const protocol2 = header.slice(start, end);
          if (protocols.has(protocol2)) {
            throw new SyntaxError(`The "${protocol2}" subprotocol is duplicated`);
          }
          protocols.add(protocol2);
          start = end = -1;
        } else {
          throw new SyntaxError(`Unexpected character at index ${i}`);
        }
      }
      if (start === -1 || end !== -1) {
        throw new SyntaxError("Unexpected end of input");
      }
      const protocol = header.slice(start, i);
      if (protocols.has(protocol)) {
        throw new SyntaxError(`The "${protocol}" subprotocol is duplicated`);
      }
      protocols.add(protocol);
      return protocols;
    }
    module2.exports = { parse };
  }
});

// node_modules/ws/lib/websocket-server.js
var require_websocket_server = __commonJS({
  "node_modules/ws/lib/websocket-server.js"(exports2, module2) {
    "use strict";
    var EventEmitter = require("events");
    var http2 = require("http");
    var { Duplex } = require("stream");
    var { createHash } = require("crypto");
    var extension2 = require_extension();
    var PerMessageDeflate2 = require_permessage_deflate();
    var subprotocol2 = require_subprotocol();
    var WebSocket2 = require_websocket();
    var { CLOSE_TIMEOUT, GUID, kWebSocket } = require_constants();
    var keyRegex = /^[+/0-9A-Za-z]{22}==$/;
    var RUNNING = 0;
    var CLOSING = 1;
    var CLOSED = 2;
    var WebSocketServer2 = class extends EventEmitter {
      /**
       * Create a `WebSocketServer` instance.
       *
       * @param {Object} options Configuration options
       * @param {Boolean} [options.allowSynchronousEvents=true] Specifies whether
       *     any of the `'message'`, `'ping'`, and `'pong'` events can be emitted
       *     multiple times in the same tick
       * @param {Boolean} [options.autoPong=true] Specifies whether or not to
       *     automatically send a pong in response to a ping
       * @param {Number} [options.backlog=511] The maximum length of the queue of
       *     pending connections
       * @param {Boolean} [options.clientTracking=true] Specifies whether or not to
       *     track clients
       * @param {Number} [options.closeTimeout=30000] Duration in milliseconds to
       *     wait for the closing handshake to finish after `websocket.close()` is
       *     called
       * @param {Function} [options.handleProtocols] A hook to handle protocols
       * @param {String} [options.host] The hostname where to bind the server
       * @param {Number} [options.maxBufferedChunks=262144] The maximum number of
       *     buffered data chunks
       * @param {Number} [options.maxFragments=16384] The maximum number of message
       *     fragments
       * @param {Number} [options.maxPayload=104857600] The maximum allowed message
       *     size
       * @param {Number} [options.maxPendingAutoPongs=60] The maximum number of
       *     pending automatic pongs
       * @param {Boolean} [options.noServer=false] Enable no server mode
       * @param {String} [options.path] Accept only connections matching this path
       * @param {(Boolean|Object)} [options.perMessageDeflate=false] Enable/disable
       *     permessage-deflate
       * @param {Number} [options.port] The port where to bind the server
       * @param {(http.Server|https.Server)} [options.server] A pre-created HTTP/S
       *     server to use
       * @param {Boolean} [options.skipUTF8Validation=false] Specifies whether or
       *     not to skip UTF-8 validation for text and close messages
       * @param {Function} [options.verifyClient] A hook to reject connections
       * @param {Function} [options.WebSocket=WebSocket] Specifies the `WebSocket`
       *     class to use. It must be the `WebSocket` class or class that extends it
       * @param {Function} [callback] A listener for the `listening` event
       */
      constructor(options, callback) {
        super();
        options = {
          allowSynchronousEvents: true,
          autoPong: true,
          maxBufferedChunks: 256 * 1024,
          maxFragments: 16 * 1024,
          maxPayload: 100 * 1024 * 1024,
          maxPendingAutoPongs: 60,
          skipUTF8Validation: false,
          perMessageDeflate: false,
          handleProtocols: null,
          clientTracking: true,
          closeTimeout: CLOSE_TIMEOUT,
          verifyClient: null,
          noServer: false,
          backlog: null,
          // use default (511 as implemented in net.js)
          server: null,
          host: null,
          path: null,
          port: null,
          WebSocket: WebSocket2,
          ...options
        };
        if (options.port == null && !options.server && !options.noServer || options.port != null && (options.server || options.noServer) || options.server && options.noServer) {
          throw new TypeError(
            'One and only one of the "port", "server", or "noServer" options must be specified'
          );
        }
        if (options.port != null) {
          this._server = http2.createServer((req, res) => {
            const body = http2.STATUS_CODES[426];
            res.writeHead(426, {
              Connection: "Upgrade",
              "Content-Length": body.length,
              "Content-Type": "text/plain",
              Upgrade: "websocket"
            });
            res.end(body);
          });
          this._server.listen(
            options.port,
            options.host,
            options.backlog,
            callback
          );
        } else if (options.server) {
          this._server = options.server;
        }
        if (this._server) {
          const emitConnection = this.emit.bind(this, "connection");
          this._removeListeners = addListeners(this._server, {
            listening: this.emit.bind(this, "listening"),
            error: this.emit.bind(this, "error"),
            upgrade: (req, socket, head) => {
              this.handleUpgrade(req, socket, head, emitConnection);
            }
          });
        }
        if (options.perMessageDeflate === true) options.perMessageDeflate = {};
        if (options.clientTracking) {
          this.clients = /* @__PURE__ */ new Set();
          this._shouldEmitClose = false;
        }
        this.options = options;
        this._state = RUNNING;
      }
      /**
       * Returns the bound address, the address family name, and port of the server
       * as reported by the operating system if listening on an IP socket.
       * If the server is listening on a pipe or UNIX domain socket, the name is
       * returned as a string.
       *
       * @return {(Object|String|null)} The address of the server
       * @public
       */
      address() {
        if (this.options.noServer) {
          throw new Error('The server is operating in "noServer" mode');
        }
        if (!this._server) return null;
        return this._server.address();
      }
      /**
       * Stop the server from accepting new connections and emit the `'close'` event
       * when all existing connections are closed.
       *
       * @param {Function} [cb] A one-time listener for the `'close'` event
       * @public
       */
      close(cb) {
        if (this._state === CLOSED) {
          if (cb) {
            this.once("close", () => {
              cb(new Error("The server is not running"));
            });
          }
          process.nextTick(emitClose, this);
          return;
        }
        if (cb) this.once("close", cb);
        if (this._state === CLOSING) return;
        this._state = CLOSING;
        if (this.options.noServer || this.options.server) {
          if (this._server) {
            this._removeListeners();
            this._removeListeners = this._server = null;
          }
          if (this.clients) {
            if (!this.clients.size) {
              process.nextTick(emitClose, this);
            } else {
              this._shouldEmitClose = true;
            }
          } else {
            process.nextTick(emitClose, this);
          }
        } else {
          const server = this._server;
          this._removeListeners();
          this._removeListeners = this._server = null;
          server.close(() => {
            emitClose(this);
          });
        }
      }
      /**
       * See if a given request should be handled by this server instance.
       *
       * @param {http.IncomingMessage} req Request object to inspect
       * @return {Boolean} `true` if the request is valid, else `false`
       * @public
       */
      shouldHandle(req) {
        if (this.options.path) {
          const index = req.url.indexOf("?");
          const pathname = index !== -1 ? req.url.slice(0, index) : req.url;
          if (pathname !== this.options.path) return false;
        }
        return true;
      }
      /**
       * Handle a HTTP Upgrade request.
       *
       * @param {http.IncomingMessage} req The request object
       * @param {Duplex} socket The network socket between the server and client
       * @param {Buffer} head The first packet of the upgraded stream
       * @param {Function} cb Callback
       * @public
       */
      handleUpgrade(req, socket, head, cb) {
        socket.on("error", socketOnError);
        const key = req.headers["sec-websocket-key"];
        const upgrade = req.headers.upgrade;
        const version = req.headers["sec-websocket-version"];
        if (req.method !== "GET") {
          const message = "Invalid HTTP method";
          abortHandshakeOrEmitwsClientError(this, req, socket, 405, message, {
            Allow: "GET"
          });
          return;
        }
        if (upgrade === void 0 || upgrade.toLowerCase() !== "websocket") {
          const message = "Invalid Upgrade header";
          abortHandshakeOrEmitwsClientError(this, req, socket, 400, message);
          return;
        }
        if (key === void 0 || !keyRegex.test(key)) {
          const message = "Missing or invalid Sec-WebSocket-Key header";
          abortHandshakeOrEmitwsClientError(this, req, socket, 400, message);
          return;
        }
        if (version !== "13" && version !== "8") {
          const message = "Missing or invalid Sec-WebSocket-Version header";
          abortHandshakeOrEmitwsClientError(this, req, socket, 400, message, {
            "Sec-WebSocket-Version": "13, 8"
          });
          return;
        }
        if (!this.shouldHandle(req)) {
          abortHandshake(socket, 400);
          return;
        }
        const secWebSocketProtocol = req.headers["sec-websocket-protocol"];
        let protocols = /* @__PURE__ */ new Set();
        if (secWebSocketProtocol !== void 0) {
          try {
            protocols = subprotocol2.parse(secWebSocketProtocol);
          } catch (err) {
            const message = "Invalid Sec-WebSocket-Protocol header";
            abortHandshakeOrEmitwsClientError(this, req, socket, 400, message);
            return;
          }
        }
        const secWebSocketExtensions = req.headers["sec-websocket-extensions"];
        const extensions = {};
        if (this.options.perMessageDeflate && secWebSocketExtensions !== void 0) {
          const perMessageDeflate = new PerMessageDeflate2({
            ...this.options.perMessageDeflate,
            isServer: true,
            maxPayload: this.options.maxPayload
          });
          try {
            const offers = extension2.parse(secWebSocketExtensions);
            if (offers[PerMessageDeflate2.extensionName]) {
              perMessageDeflate.accept(offers[PerMessageDeflate2.extensionName]);
              extensions[PerMessageDeflate2.extensionName] = perMessageDeflate;
            }
          } catch (err) {
            const message = "Invalid or unacceptable Sec-WebSocket-Extensions header";
            abortHandshakeOrEmitwsClientError(this, req, socket, 400, message);
            return;
          }
        }
        if (this.options.verifyClient) {
          const info = {
            origin: req.headers[`${version === "8" ? "sec-websocket-origin" : "origin"}`],
            secure: !!(req.socket.authorized || req.socket.encrypted),
            req
          };
          if (this.options.verifyClient.length === 2) {
            this.options.verifyClient(info, (verified, code, message, headers) => {
              if (!verified) {
                return abortHandshake(socket, code || 401, message, headers);
              }
              this.completeUpgrade(
                extensions,
                key,
                protocols,
                req,
                socket,
                head,
                cb
              );
            });
            return;
          }
          if (!this.options.verifyClient(info)) return abortHandshake(socket, 401);
        }
        this.completeUpgrade(extensions, key, protocols, req, socket, head, cb);
      }
      /**
       * Upgrade the connection to WebSocket.
       *
       * @param {Object} extensions The accepted extensions
       * @param {String} key The value of the `Sec-WebSocket-Key` header
       * @param {Set} protocols The subprotocols
       * @param {http.IncomingMessage} req The request object
       * @param {Duplex} socket The network socket between the server and client
       * @param {Buffer} head The first packet of the upgraded stream
       * @param {Function} cb Callback
       * @throws {Error} If called more than once with the same socket
       * @private
       */
      completeUpgrade(extensions, key, protocols, req, socket, head, cb) {
        if (!socket.readable || !socket.writable) return socket.destroy();
        if (socket[kWebSocket]) {
          throw new Error(
            "server.handleUpgrade() was called more than once with the same socket, possibly due to a misconfiguration"
          );
        }
        if (this._state > RUNNING) return abortHandshake(socket, 503);
        const digest = createHash("sha1").update(key + GUID).digest("base64");
        const headers = [
          "HTTP/1.1 101 Switching Protocols",
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Accept: ${digest}`
        ];
        const ws = new this.options.WebSocket(null, void 0, this.options);
        if (protocols.size) {
          const protocol = this.options.handleProtocols ? this.options.handleProtocols(protocols, req) : protocols.values().next().value;
          if (protocol) {
            headers.push(`Sec-WebSocket-Protocol: ${protocol}`);
            ws._protocol = protocol;
          }
        }
        if (extensions[PerMessageDeflate2.extensionName]) {
          const params = extensions[PerMessageDeflate2.extensionName].params;
          const value = extension2.format({
            [PerMessageDeflate2.extensionName]: [params]
          });
          headers.push(`Sec-WebSocket-Extensions: ${value}`);
          ws._extensions = extensions;
        }
        this.emit("headers", headers, req);
        socket.write(headers.concat("\r\n").join("\r\n"));
        socket.removeListener("error", socketOnError);
        ws.setSocket(socket, head, {
          allowSynchronousEvents: this.options.allowSynchronousEvents,
          maxBufferedChunks: this.options.maxBufferedChunks,
          maxFragments: this.options.maxFragments,
          maxPayload: this.options.maxPayload,
          skipUTF8Validation: this.options.skipUTF8Validation
        });
        if (this.clients) {
          this.clients.add(ws);
          ws.on("close", () => {
            this.clients.delete(ws);
            if (this._shouldEmitClose && !this.clients.size) {
              process.nextTick(emitClose, this);
            }
          });
        }
        cb(ws, req);
      }
    };
    module2.exports = WebSocketServer2;
    function addListeners(server, map) {
      for (const event of Object.keys(map)) server.on(event, map[event]);
      return function removeListeners() {
        for (const event of Object.keys(map)) {
          server.removeListener(event, map[event]);
        }
      };
    }
    function emitClose(server) {
      server._state = CLOSED;
      server.emit("close");
    }
    function socketOnError() {
      this.destroy();
    }
    function abortHandshake(socket, code, message, headers) {
      message = message || http2.STATUS_CODES[code];
      headers = {
        Connection: "close",
        "Content-Type": "text/html",
        "Content-Length": Buffer.byteLength(message),
        ...headers
      };
      socket.once("finish", socket.destroy);
      socket.end(
        `HTTP/1.1 ${code} ${http2.STATUS_CODES[code]}\r
` + Object.keys(headers).map((h) => `${h}: ${headers[h]}`).join("\r\n") + "\r\n\r\n" + message
      );
    }
    function abortHandshakeOrEmitwsClientError(server, req, socket, code, message, headers) {
      if (server.listenerCount("wsClientError")) {
        const err = new Error(message);
        Error.captureStackTrace(err, abortHandshakeOrEmitwsClientError);
        server.emit("wsClientError", err, socket, req);
      } else {
        abortHandshake(socket, code, message, headers);
      }
    }
  }
});

// scripts/lib/browser-profiles.mjs
var import_node_os = require("node:os");
var import_node_path = require("node:path");

// scripts/lib/agent-model-config.mjs
var MODEL_ALIAS_GROUPS = ["haiku", "sonnet", "opus", "fable"];
var MODEL_ALIAS_TARGETS = [...MODEL_ALIAS_GROUPS, "inherit"];

// scripts/lib/browser-profiles.mjs
function browserDataDir(profileName) {
  return (0, import_node_path.join)((0, import_node_os.homedir)(), ".omc", "browser", profileName);
}
function browserStateDir() {
  return (0, import_node_path.join)((0, import_node_os.homedir)(), ".omc", "browser", ".state");
}

// scripts/lib/firefox-hub-protocol.mjs
var import_node_fs = require("node:fs");
var import_node_path2 = require("node:path");
var HUB_PROTOCOL = 1;
var FIREFOX_PROFILE_DIR = "firefox_mcp_profile";
function hubPaths(profileName) {
  const dir = browserStateDir();
  return {
    state: (0, import_node_path2.join)(dir, `${profileName}.firefox.json`),
    lock: (0, import_node_path2.join)(dir, `${profileName}.firefox.lock`),
    log: (0, import_node_path2.join)(dir, `${profileName}.firefox-hub.log`)
  };
}
function readHubState(path) {
  let parsed;
  try {
    parsed = JSON.parse((0, import_node_fs.readFileSync)(path, "utf8"));
  } catch {
    return null;
  }
  const valid = parsed !== null && typeof parsed === "object" && Number.isInteger(parsed.protocol) && Number.isInteger(parsed.pid) && typeof parsed.start === "string" && Number.isInteger(parsed.port) && typeof parsed.token === "string";
  return valid ? parsed : null;
}
function writeHubState(path, state) {
  (0, import_node_fs.mkdirSync)((0, import_node_path2.dirname)(path), { recursive: true, mode: 448 });
  const temp = `${path}.${process.pid}.tmp`;
  (0, import_node_fs.writeFileSync)(temp, JSON.stringify(state), { mode: 384 });
  (0, import_node_fs.renameSync)(temp, path);
}
function sendLine(socket, value) {
  socket.write(`${JSON.stringify(value)}
`);
}
function readLine(socket, { maxBytes = 4096, timeoutMs = 5e3 } = {}) {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const timer = setTimeout(() => fail2(new Error(`no line within ${timeoutMs} ms`)), timeoutMs);
    function stop() {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("error", fail2);
      socket.off("close", onClose);
    }
    function fail2(error) {
      stop();
      socket.destroy();
      reject(error);
    }
    function onClose() {
      fail2(new Error("connection closed before a line arrived"));
    }
    function onData(chunk) {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf(10);
      if (end < 0 ? buffer.length > maxBytes : end > maxBytes) {
        fail2(new Error(`line is longer than ${maxBytes} bytes`));
        return;
      }
      if (end < 0) return;
      let value;
      try {
        value = JSON.parse(buffer.subarray(0, end).toString("utf8"));
      } catch {
        fail2(new Error("line is not JSON"));
        return;
      }
      stop();
      socket.pause();
      resolve({ value, rest: buffer.subarray(end + 1) });
    }
    socket.on("data", onData);
    socket.on("error", fail2);
    socket.on("close", onClose);
  });
}

// scripts/lib/windows-search.mjs
var VARIABLE = "NoDefaultCurrentDirectoryInExePath";
function isVariable(key) {
  return key.toUpperCase() === VARIABLE.toUpperCase();
}
function hardenWindowsExeSearch() {
  if (process.platform !== "win32") return;
  for (const key of Object.keys(process.env)) {
    if (isVariable(key)) delete process.env[key];
  }
  process.env[VARIABLE] = "1";
}

// scripts/firefox-hub/hub.mjs
var import_node_crypto2 = require("node:crypto");
var import_node_fs5 = require("node:fs");
var import_node_http = __toESM(require("node:http"), 1);
var import_node_net2 = __toESM(require("node:net"), 1);

// node_modules/ws/wrapper.mjs
var import_stream = __toESM(require_stream(), 1);
var import_extension = __toESM(require_extension(), 1);
var import_permessage_deflate = __toESM(require_permessage_deflate(), 1);
var import_receiver = __toESM(require_receiver(), 1);
var import_sender = __toESM(require_sender(), 1);
var import_subprotocol = __toESM(require_subprotocol(), 1);
var import_websocket = __toESM(require_websocket(), 1);
var import_websocket_server = __toESM(require_websocket_server(), 1);
var wrapper_default = import_websocket.default;

// scripts/lib/browser-session.mjs
var import_node_fs2 = require("node:fs");

// scripts/lib/state-lock.mjs
var import_fs = require("fs");
var import_child_process = require("child_process");
var import_module = require("module");
var require2 = (0, import_module.createRequire)(importMetaUrl);
var SQLITE_NATIVE_BINDING = "better_sqlite3.node";
var SQLITE_NATIVE_BINDING_REMEDIATION = "Run `npm rebuild better-sqlite3` in the OMC plugin directory, then restart Claude Code.";
var Database = null;
var sqliteBindingLoadError = null;
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}
function nativeBindingDiagnostic(detail) {
  const normalizedDetail = detail?.split(/\r?\n/, 1)[0].replace(/\s+/g, " ").trim().slice(0, 240);
  const suffix = normalizedDetail ? ` Loader error: ${normalizedDetail}` : "";
  return `better-sqlite3 native binding (${SQLITE_NATIVE_BINDING}) is unavailable. State mutation is using the file-lock fallback. ${SQLITE_NATIVE_BINDING_REMEDIATION}${suffix}`;
}
try {
  const loaded = require2("better-sqlite3");
  const candidate = typeof loaded === "function" ? loaded : loaded?.default;
  if (typeof candidate !== "function") throw new Error("better-sqlite3 did not export a Database constructor");
  Database = candidate;
} catch (error) {
  sqliteBindingLoadError = nativeBindingDiagnostic(errorMessage(error));
}
function processStartIdentity(pid, timeoutMs = 3e3) {
  if (process.env.NODE_ENV === "test" && process.env.OMC_TEST_EMERGENCY_PROCESS_START_UNKNOWN_PID === String(pid)) return null;
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  if (process.platform === "linux") {
    try {
      const stat = (0, import_fs.readFileSync)(`/proc/${pid}/stat`, "utf8");
      const end = stat.lastIndexOf(")");
      const fields = end < 0 ? [] : stat.slice(end + 2).trim().split(/\s+/);
      return fields[19] && /^\d+$/.test(fields[19]) ? fields[19] : null;
    } catch (error) {
      return error?.code === "ENOENT" ? "absent" : null;
    }
  }
  if (process.platform === "darwin") {
    if (timeoutMs <= 0) return null;
    try {
      const result = (0, import_child_process.spawnSync)("ps", ["-p", String(pid), "-o", "lstart="], {
        encoding: "utf8",
        timeout: Math.max(1, Math.min(2e3, Math.floor(timeoutMs))),
        env: { ...process.env, LC_ALL: "C" }
      });
      if (result.status === 0 && result.stdout) {
        const time = new Date(result.stdout.trim()).getTime();
        if (!Number.isNaN(time)) return String(time);
      }
    } catch {
    }
  }
  if (process.platform === "win32") {
    if (timeoutMs <= 0) return null;
    try {
      const result = (0, import_child_process.spawnSync)("powershell", [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `$p = Get-Process -Id ${pid} -ErrorAction Stop; if ($p -and $p.StartTime) { $p.StartTime.ToUniversalTime().Ticks }`
      ], { encoding: "utf8", timeout: Math.max(1, Math.min(3e3, Math.floor(timeoutMs))), windowsHide: true });
      const ticks = result.status === 0 ? result.stdout.trim().match(/^\d+$/)?.[0] : null;
      if (ticks) return `ticks:${ticks}`;
    } catch {
    }
  }
  try {
    process.kill(pid, 0);
    return null;
  } catch (error) {
    return error?.code === "ESRCH" ? "absent" : null;
  }
}
var PS_START_ENV = { LC_ALL: "C", TZ: "UTC" };
function psStartText(pid, env) {
  const ps = (0, import_child_process.spawnSync)("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env });
  const out = ps.status === 0 ? ps.stdout.trim() : "";
  return out === "" ? null : out;
}
function recordedStartIdentity(pid) {
  if (process.env.NODE_ENV === "test" && process.env.OMC_TEST_EMERGENCY_PROCESS_START_UNKNOWN_PID === String(pid)) return null;
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  if (process.platform === "win32") {
    const identity = processStartIdentity(pid);
    return identity === "absent" ? null : identity;
  }
  if (process.platform === "linux") {
    try {
      const stat = (0, import_fs.readFileSync)(`/proc/${pid}/stat`, "utf8");
      return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] || null;
    } catch {
      return null;
    }
  }
  return psStartText(pid, { ...process.env, ...PS_START_ENV });
}
function compareStartIdentity(pid, recorded) {
  if (typeof recorded !== "string" || recorded === "") return "unknown";
  const current = recordedStartIdentity(pid);
  if (current === null) return "unknown";
  if (current === recorded) return "same";
  if (process.platform !== "linux" && process.platform !== "win32" && psStartText(pid, process.env) === recorded) return "same";
  return "other";
}

// scripts/lib/browser-session.mjs
function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const stat = (0, import_node_fs2.readFileSync)(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
  } catch {
    return true;
  }
}
function startTimeOf(pid) {
  return recordedStartIdentity(pid);
}

// scripts/lib/firefox-running.mjs
var import_node_fs3 = require("node:fs");
var import_node_path3 = require("node:path");
function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}
function pidLinkAlive(path) {
  let target;
  try {
    target = (0, import_node_fs3.readlinkSync)(path);
  } catch {
    return false;
  }
  const pid = Number.parseInt(target.slice(target.lastIndexOf(":") + 1).replace(/^\+/, ""), 10);
  return Number.isSafeInteger(pid) && pidAlive(pid);
}
function heldOpen(path) {
  let fd;
  try {
    fd = (0, import_node_fs3.openSync)(path, "r");
  } catch (error) {
    return error.code !== "ENOENT";
  }
  (0, import_node_fs3.closeSync)(fd);
  return false;
}
function firefoxRunning(dataDir, platform = process.platform) {
  const profile2 = (0, import_node_path3.join)(dataDir, FIREFOX_PROFILE_DIR);
  if (platform === "win32") return heldOpen((0, import_node_path3.join)(profile2, "parent.lock"));
  return pidLinkAlive((0, import_node_path3.join)(profile2, platform === "darwin" ? ".parentlock" : "lock"));
}

// scripts/firefox-hub/firefox.mjs
var import_node_child_process = require("node:child_process");
var import_node_fs4 = require("node:fs");
var import_node_os2 = require("node:os");
var import_node_path4 = require("node:path");
var import_promises = require("node:timers/promises");

// scripts/firefox-hub/marionette.mjs
var import_node_net = __toESM(require("node:net"), 1);
var MAX_FRAME_BYTES = 1048576;
var GREETING = { applicationType: "gecko", marionetteProtocol: 3 };
function encodeFrame(value) {
  const text = JSON.stringify(value);
  return Buffer.from(`${Buffer.byteLength(text)}:${text}`);
}
function createFrameReader({ onFrame, onInvalid, maxBytes = MAX_FRAME_BYTES }) {
  let buffer = Buffer.alloc(0);
  let broken = false;
  const invalid = (reason) => {
    broken = true;
    buffer = Buffer.alloc(0);
    onInvalid(reason);
  };
  return (chunk) => {
    if (broken) return;
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
    for (; ; ) {
      const colon = buffer.indexOf(58);
      if (colon < 0) {
        const head2 = buffer.subarray(0, Math.min(buffer.length, 11)).toString("latin1");
        if (!/^\d{0,10}$/.test(head2)) invalid("bad-length");
        return;
      }
      const head = buffer.subarray(0, colon).toString("latin1");
      if (!/^\d{1,10}$/.test(head)) return invalid("bad-length");
      const length = Number(head);
      if (length > maxBytes) return invalid("frame-too-large");
      if (buffer.length < colon + 1 + length) return;
      const text = buffer.subarray(colon + 1, colon + 1 + length).toString("utf8");
      buffer = buffer.subarray(colon + 1 + length);
      onFrame(text);
    }
  };
}
function codedError(code, message) {
  return Object.assign(new Error(message), { code });
}
var messageOf = (error) => error?.message ?? String(error);
function connectMarionette(port, { timeoutMs = 2e3 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = import_node_net.default.connect(port, "127.0.0.1");
    const pending = /* @__PURE__ */ new Map();
    const closeHandlers = [];
    let nextId = 1;
    let greeted = false;
    let closed = false;
    const timer = setTimeout(() => {
      handshakeFailed(codedError("TIMEOUT", `Marionette on port ${port} did not greet within ${timeoutMs} ms`));
    }, timeoutMs);
    function handshakeFailed(error) {
      clearTimeout(timer);
      socket.destroy();
      reject(error);
    }
    const reader = createFrameReader({
      onFrame(text) {
        if (!greeted) {
          let greeting = null;
          try {
            greeting = JSON.parse(text);
          } catch {
          }
          if (greeting?.applicationType !== GREETING.applicationType || greeting?.marionetteProtocol !== GREETING.marionetteProtocol) {
            handshakeFailed(codedError("INVALID", `Marionette on port ${port} sent a wrong greeting`));
            return;
          }
          greeted = true;
          clearTimeout(timer);
          resolve({ call, onClose, close });
          return;
        }
        let msg = null;
        try {
          msg = JSON.parse(text);
        } catch {
        }
        if (!Array.isArray(msg) || msg[0] !== 1 || !pending.has(msg[1])) {
          socket.destroy();
          return;
        }
        const waiter = pending.get(msg[1]);
        pending.delete(msg[1]);
        if (msg[2] === null) {
          waiter.ok(msg[3]);
        } else {
          waiter.bad(codedError(msg[2]?.error, msg[2]?.message ?? msg[2]?.error));
        }
      },
      onInvalid() {
        if (!greeted) {
          handshakeFailed(codedError("INVALID", `Marionette on port ${port} sent bytes that are not frames`));
        } else {
          socket.destroy();
        }
      }
    });
    socket.on("data", reader);
    socket.on("error", (error) => {
      if (!greeted) handshakeFailed(codedError(error.code === "ECONNREFUSED" ? "REFUSED" : "BUSY", error.message));
    });
    socket.on("close", () => {
      closed = true;
      clearTimeout(timer);
      if (!greeted) {
        reject(codedError("BUSY", `Marionette on port ${port} closed the connection before the greeting`));
      }
      for (const waiter of pending.values()) waiter.bad(codedError("CLOSED", "the Marionette connection is closed"));
      pending.clear();
      for (const cb of closeHandlers) cb();
    });
    function call(name, params = {}) {
      return new Promise((ok, bad) => {
        if (closed) {
          bad(codedError("CLOSED", "the Marionette connection is closed"));
          return;
        }
        const id = nextId++;
        pending.set(id, { ok, bad });
        socket.write(encodeFrame([0, id, name, params]));
      });
    }
    function onClose(cb) {
      closeHandlers.push(cb);
    }
    function close() {
      socket.destroy();
    }
  });
}
function serveMarionette(socket, { onNewSession, onDeleteSession, onClose }) {
  const reply = (value) => {
    if (!socket.destroyed) socket.write(encodeFrame(value));
  };
  async function handle(text) {
    let request = null;
    try {
      request = JSON.parse(text);
    } catch {
    }
    if (!Array.isArray(request) || request.length !== 4 || request[0] !== 0) {
      socket.destroy();
      return;
    }
    const [, id, name, params] = request;
    try {
      if (name === "WebDriver:NewSession") {
        try {
          const { sessionId, capabilities } = await onNewSession(params);
          reply([1, id, null, { sessionId, capabilities }]);
        } catch (error) {
          reply([1, id, { error: "session not created", message: messageOf(error), stacktrace: "" }, null]);
        }
      } else if (name === "WebDriver:DeleteSession") {
        await onDeleteSession();
        reply([1, id, null, { value: null }]);
      } else {
        reply([1, id, { error: "unknown command", message: `${name} is not supported`, stacktrace: "" }, null]);
      }
    } catch (error) {
      reply([1, id, { error: "unknown error", message: messageOf(error), stacktrace: "" }, null]);
    }
  }
  const reader = createFrameReader({
    onFrame: (text) => {
      handle(text);
    },
    onInvalid: () => socket.destroy()
  });
  socket.on("data", reader);
  socket.on("error", () => socket.destroy());
  socket.on("close", () => onClose?.());
  reply(GREETING);
}

// scripts/firefox-hub/firefox.mjs
var MAX_PAYLOAD = 536870912;
var SESSION = { webSocketUrl: true, unhandledPromptBehavior: "ignore" };
var BUSY = /* @__PURE__ */ Symbol("busy");
var BUSY_STEP_MS = 250;
var BUSY_WAIT_MS = 5e3;
var START_STEP_MS = 250;
var RUNNING_WAIT_MS = 1e4;
var QUIT_STEP_MS = 100;
var SESSION_LIMIT_MS = 1e4;
var RESCUE_MS = 6e4;
var RESCUE_QUIT_MS = 3e4;
var LOST = "omc-browser: the connection to Firefox was lost";
var USER_PREFS = [
  ["browser.startup.page", 0],
  ["dom.confirm_repost.testing.always_accept", true],
  ["browser.sessionstore.resume_from_crash", false],
  ["browser.warnOnQuit", false],
  ["browser.shell.checkDefaultBrowser", false],
  ["datareporting.policy.dataSubmissionPolicyBypassNotification", true]
];
function coded(code, message) {
  return Object.assign(new Error(message), { code });
}
function profileDir(dataDir) {
  return (0, import_node_path4.join)(dataDir, FIREFOX_PROFILE_DIR);
}
function readPort(dataDir) {
  let text;
  try {
    text = (0, import_node_fs4.readFileSync)((0, import_node_path4.join)(profileDir(dataDir), "MarionetteActivePort"), "utf8").trim();
  } catch {
    return null;
  }
  return /^\d+$/.test(text) ? Number(text) : null;
}
function listenerUids(port) {
  const uids = [];
  let readable = 0;
  for (const file of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    let lines;
    try {
      lines = (0, import_node_fs4.readFileSync)(file, "utf8").split("\n").slice(1);
    } catch {
      continue;
    }
    readable += 1;
    for (const line of lines) {
      const fields = line.trim().split(/\s+/);
      if (fields.length < 8 || fields[3] !== "0A") continue;
      if (Number.parseInt(fields[1].slice(fields[1].lastIndexOf(":") + 1), 16) === port) uids.push(Number(fields[7]));
    }
  }
  if (readable === 0) throw new Error("omc-browser: /proc/net/tcp cannot be read, so the owner of the Firefox port is unknown");
  return uids;
}
function portOwnedHere(port, listeners) {
  if (process.platform !== "linux") return true;
  const uids = listeners(port);
  if (uids.some((uid) => uid !== process.getuid())) {
    throw new Error(`omc-browser: port ${port} is held by another user; Firefox is not taken over`);
  }
  return uids.length > 0;
}
function sameFolder(a, b) {
  try {
    const left = (0, import_node_fs4.realpathSync)(a);
    const right = (0, import_node_fs4.realpathSync)(b);
    return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
  } catch {
    return false;
  }
}
function limited(work, timeoutMs = SESSION_LIMIT_MS) {
  let timer = null;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(coded("unknown error", `omc-browser: Firefox did not answer within ${timeoutMs / 1e3} s`));
    }, timeoutMs);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}
async function takeSession(marionette, timeoutMs) {
  let socket = null;
  const take = async () => {
    const session = await marionette.call("WebDriver:NewSession", SESSION);
    socket = new wrapper_default(session.capabilities.webSocketUrl, { perMessageDeflate: false, maxPayload: MAX_PAYLOAD });
    await new Promise((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    return { session, socket };
  };
  try {
    return await limited(take(), timeoutMs);
  } catch (error) {
    marionette.close();
    socket?.terminate();
    throw error;
  }
}
async function deleteSession(marionette) {
  await limited(marionette.call("WebDriver:DeleteSession", {}).catch(() => {
  })).catch(() => {
  });
}
function running(child) {
  return child.exitCode === null && child.signalCode === null;
}
function terminate(child) {
  if (running(child)) child.kill("SIGTERM");
}
function wrapFirefox({ marionette, socket, session, launched }) {
  const capabilities = session.capabilities;
  const pid = capabilities["moz:processID"];
  const pending = /* @__PURE__ */ new Map();
  const eventHandlers = [];
  const closeHandlers = [];
  let nextId = 1;
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    for (const waiter of pending.values()) waiter.reject(coded("unknown error", LOST));
    pending.clear();
    marionette.close();
    socket.terminate();
    for (const handler of closeHandlers) handler();
  }
  marionette.onClose(close);
  socket.on("error", () => {
  });
  socket.on("close", close);
  socket.on("message", (data) => {
    let message;
    try {
      message = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (message.type === "event") {
      for (const handler of eventHandlers) handler(message);
      return;
    }
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    if (message.type === "success") waiter.resolve(message.result);
    else waiter.reject(coded(message.error, message.message));
  });
  return {
    pid,
    headless: capabilities["moz:headless"],
    sessionId: session.sessionId,
    capabilities,
    launched,
    send(method, params = {}) {
      return new Promise((resolve, reject) => {
        if (closed) {
          reject(coded("unknown error", LOST));
          return;
        }
        const id = nextId++;
        pending.set(id, { resolve, reject });
        socket.send(JSON.stringify({ id, method, params }));
      });
    },
    onEvent(handler) {
      eventHandlers.push(handler);
    },
    onClose(handler) {
      if (closed) handler();
      else closeHandlers.push(handler);
    },
    async quit({ timeoutMs = 3e4 } = {}) {
      marionette.call("Marionette:Quit", { flags: ["eAttemptQuit"] }).catch(() => {
      });
      const deadline = Date.now() + timeoutMs;
      while (isAlive(pid) && Date.now() < deadline) await (0, import_promises.setTimeout)(QUIT_STEP_MS);
      return !isAlive(pid);
    },
    // Ends the session and closes its connections. Firefox keeps running.
    async endSession() {
      await deleteSession(marionette);
      close();
    },
    close
  };
}
async function adoptOnce(port, dataDir, timeoutMs) {
  let marionette;
  try {
    marionette = await connectMarionette(port);
  } catch (error) {
    return error.code === "BUSY" ? BUSY : null;
  }
  const { session, socket } = await takeSession(marionette, timeoutMs);
  if (!sameFolder(session.capabilities["moz:profile"], profileDir(dataDir))) {
    await deleteSession(marionette);
    socket.terminate();
    marionette.close();
    return null;
  }
  return wrapFirefox({ marionette, socket, session, launched: false });
}
async function adoptFirefox({ dataDir, timeoutMs = SESSION_LIMIT_MS, listeners = listenerUids }) {
  if (process.platform !== "darwin" && !firefoxRunning(dataDir)) return null;
  const port = readPort(dataDir);
  if (port === null) return null;
  const deadline = Date.now() + BUSY_WAIT_MS;
  for (; ; ) {
    if (!portOwnedHere(port, listeners)) return null;
    const result = await adoptOnce(port, dataDir, timeoutMs);
    if (result !== BUSY) return result;
    if (Date.now() >= deadline) {
      throw new Error(`omc-browser: ${dataDir} is controlled by another program; close that Firefox and retry`);
    }
    await (0, import_promises.setTimeout)(BUSY_STEP_MS);
  }
}
async function startOnce(dataDir, timeoutMs, listeners) {
  const port = readPort(dataDir);
  if (port === null || !portOwnedHere(port, listeners)) return null;
  let marionette;
  try {
    marionette = await connectMarionette(port);
  } catch {
    return null;
  }
  try {
    const { session, socket } = await takeSession(marionette, timeoutMs);
    return wrapFirefox({ marionette, socket, session, launched: true });
  } catch {
    return null;
  }
}
async function waitForExit(dataDir) {
  const deadline = Date.now() + RUNNING_WAIT_MS;
  while (firefoxRunning(dataDir)) {
    if (Date.now() >= deadline) throw new Error(`omc-browser: ${dataDir} is used by another Firefox; close it and retry`);
    await (0, import_promises.setTimeout)(START_STEP_MS);
  }
}
async function quitThrough(port, { rescueSessionMs, rescueQuitMs, listeners }) {
  if (!portOwnedHere(port, listeners)) throw new Error("omc-browser: nothing listens on the Firefox port");
  const marionette = await connectMarionette(port);
  const { session, socket } = await takeSession(marionette, rescueSessionMs);
  const firefox = wrapFirefox({ marionette, socket, session, launched: true });
  const quit = await firefox.quit({ timeoutMs: rescueQuitMs });
  firefox.close();
  return quit;
}
async function rescue(child, dataDir, headless, { rescueMs, rescueSessionMs, rescueQuitMs, listeners }) {
  if (!headless) return;
  try {
    const deadline = Date.now() + rescueMs;
    let port = readPort(dataDir);
    while (port === null && running(child) && Date.now() < deadline) {
      await (0, import_promises.setTimeout)(START_STEP_MS);
      port = readPort(dataDir);
    }
    if (port === null) {
      terminate(child);
      return;
    }
    if (!await quitThrough(port, { rescueSessionMs, rescueQuitMs, listeners })) terminate(child);
  } catch (error) {
    if (error.code !== "session not created") terminate(child);
  }
}
async function launchFirefox({
  dataDir,
  firefoxPath,
  headless,
  timeoutMs = 4e4,
  rescueMs = RESCUE_MS,
  rescueSessionMs = SESSION_LIMIT_MS,
  rescueQuitMs = RESCUE_QUIT_MS,
  listeners = listenerUids
}) {
  if (firefoxPath === null) {
    throw new Error("omc-browser: no Firefox executable found; install Firefox or set the executablePath of the profile");
  }
  await waitForExit(dataDir);
  const folder = profileDir(dataDir);
  (0, import_node_fs4.mkdirSync)(folder, { recursive: true, mode: 448 });
  (0, import_node_fs4.rmSync)((0, import_node_path4.join)(folder, "MarionetteActivePort"), { force: true });
  (0, import_node_fs4.writeFileSync)(
    (0, import_node_path4.join)(folder, "user.js"),
    USER_PREFS.map(([name, value]) => `user_pref(${JSON.stringify(name)}, ${JSON.stringify(value)});
`).join("")
  );
  const args = ["--no-remote", "--profile", folder, "--marionette", "--remote-debugging-port=0"];
  if (headless) args.push("--headless");
  args.push("about:blank");
  const child = (0, import_node_child_process.spawn)(firefoxPath, args, {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    cwd: (0, import_node_os2.homedir)(),
    env: { ...process.env, MOZ_DISABLE_UPDATE_PROCESSING: "1", MOZ_MARIONETTE_PREF_STATE_ACROSS_RESTARTS: '{"marionette.port":0}' }
  });
  child.on("error", () => {
  });
  child.unref();
  await new Promise((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  const deadline = Date.now() + timeoutMs;
  try {
    for (; ; ) {
      const firefox = await startOnce(dataDir, deadline - Date.now(), listeners);
      if (firefox) return firefox;
      if (Date.now() >= deadline) break;
      await (0, import_promises.setTimeout)(START_STEP_MS);
    }
  } catch (error) {
    terminate(child);
    throw error;
  }
  const rescueOptions = { rescueMs, rescueSessionMs, rescueQuitMs, listeners };
  throw Object.assign(new Error(`omc-browser: Firefox pid ${child.pid} did not start within ${timeoutMs / 1e3} s`), {
    rescue: rescue(child, dataDir, headless, rescueOptions)
  });
}

// scripts/firefox-hub/lanes.mjs
var import_node_crypto = require("node:crypto");
var EVENTS = [
  "browsingContext.contextCreated",
  "browsingContext.contextDestroyed",
  "browsingContext.userPromptOpened",
  "browsingContext.userPromptClosed",
  "browsingContext.downloadWillBegin",
  "browsingContext.downloadEnd"
];
var CONTEXT_CREATED = "browsingContext.contextCreated";
var CONTEXT_DESTROYED = "browsingContext.contextDestroyed";
var PROMPT_OPENED = "browsingContext.userPromptOpened";
var PROMPT_CLOSED = "browsingContext.userPromptClosed";
var DOWNLOAD_BEGIN = "browsingContext.downloadWillBegin";
var DOWNLOAD_END = "browsingContext.downloadEnd";
var OWN_CONTEXT_COMMANDS = /* @__PURE__ */ new Set([
  "browsingContext.navigate",
  "browsingContext.traverseHistory",
  "browsingContext.setViewport",
  "browsingContext.captureScreenshot",
  "browsingContext.print",
  "browsingContext.handleUserPrompt",
  "input.performActions",
  "input.setFiles"
]);
var COMMANDS = /* @__PURE__ */ new Set([
  "browsingContext.getTree",
  "browsingContext.create",
  "browsingContext.close",
  "browsingContext.activate",
  "browsingContext.startScreencast",
  "browsingContext.stopScreencast",
  "script.evaluate",
  "script.callFunction",
  "session.subscribe",
  "session.unsubscribe",
  ...OWN_CONTEXT_COMMANDS
]);
var SUBSCRIBE_PARAMS = /* @__PURE__ */ new Set(["events", "contexts"]);
var LaneError = class extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
};
var noSuchFrame = () => new LaneError("no such frame", "omc-browser: this page does not belong to this session");
var invalidArgument = (name) => new LaneError("invalid argument", `omc-browser: ${name} is not available in the shared Firefox`);
var unknownCommand = (name) => new LaneError("unknown command", `omc-browser: ${name} is not available in the shared Firefox`);
var connectionLost = () => new LaneError("unknown error", "omc-browser: the connection to Firefox was lost");
var sessionClosed = () => new LaneError("unknown error", "omc-browser: this session is closed");
var timedOut = (method, ms) => new LaneError("unknown error", `omc-browser: Firefox did not finish ${method} within ${Number((ms / 1e3).toFixed(3))} s`);
function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function failure(id, error) {
  return {
    type: "error",
    id,
    error: typeof error?.code === "string" ? error.code : "unknown error",
    message: typeof error?.message === "string" ? error.message : "omc-browser: Firefox failed"
  };
}
function wants(sub, method, context) {
  return sub.events.has(method) && (sub.contexts === null || sub.contexts.has(context));
}
var Lanes = class {
  #call;
  #queueTimeoutMs;
  #replayDelayMs;
  #agents = /* @__PURE__ */ new Map();
  // agent -> { emit, subs }
  #started = false;
  #headless = true;
  #gen = 0;
  #parent = /* @__PURE__ */ new Map();
  // context -> parent context, or null for a top-level tab
  #owners = /* @__PURE__ */ new Map();
  // top-level context -> agent
  #created = /* @__PURE__ */ new Map();
  // context -> contextCreated params
  #prompts = /* @__PURE__ */ new Map();
  // context -> open userPromptOpened params
  #startup = /* @__PURE__ */ new Set();
  // blank tab that the launch opened
  #screencasts = /* @__PURE__ */ new Map();
  // screencast id -> the agent that started it
  #queue = [];
  // create and activate jobs waiting for their turn
  #current = null;
  // the job that Firefox is working on
  constructor({ send, queueTimeoutMs = 8e3, replayDelayMs = 50 }) {
    this.#call = async (method, params) => send(method, params);
    this.#queueTimeoutMs = queueTimeoutMs;
    this.#replayDelayMs = replayDelayMs;
  }
  // Called with the first getTree after Firefox starts. `launched` is true when this hub started Firefox.
  start({ contexts = [], headless, launched }) {
    this.#clearState();
    this.#started = true;
    this.#headless = Boolean(headless);
    const walk = (list, parent) => {
      for (const info of list) {
        this.#parent.set(info.context, parent);
        if (parent === null && launched && info.url === "about:blank") this.#startup.add(info.context);
        walk(info.children ?? [], info.context);
      }
    };
    walk(contexts, null);
  }
  // Firefox is gone: forget every tab, dialog and recording, and fail the waiting jobs.
  reset() {
    this.#gen++;
    this.#started = false;
    const pending = this.#current ? [...this.#queue, this.#current] : [...this.#queue];
    this.#queue = [];
    this.#current = null;
    this.#clearState();
    for (const entry of pending) this.#reject(entry, connectionLost());
  }
  addAgent(agent) {
    if (!this.#agents.has(agent)) this.#agents.set(agent, { emit: null, subs: [] });
  }
  // A new BiDi session of the agent. Subscriptions of the previous session are gone.
  attach(agent, emit) {
    const rec = this.#record(agent);
    rec.emit = emit;
    rec.subs = [];
  }
  // The BiDi session ended. The agent's tabs stay its own.
  detach(agent) {
    const rec = this.#agents.get(agent);
    if (rec) {
      rec.emit = null;
      rec.subs = [];
    }
  }
  // Runs one agent command. Resolves with the BiDi response; never rejects.
  async handle(agent, command) {
    const id = command?.id;
    try {
      return { type: "success", id, result: await this.#dispatch(agent, command) };
    } catch (error) {
      return failure(id, error);
    }
  }
  // The agent is gone: stop its recordings, dismiss its dialogs, close its tabs and drop its waiting jobs.
  async dropAgent(agent) {
    if (!this.#agents.has(agent)) return;
    const dropped = this.#queue.filter((entry) => entry.agent === agent);
    this.#queue = this.#queue.filter((entry) => entry.agent !== agent);
    for (const entry of dropped) this.#reject(entry, sessionClosed());
    this.#agents.delete(agent);
    for (const [screencast, owner] of [...this.#screencasts]) {
      if (owner !== agent) continue;
      this.#screencasts.delete(screencast);
      await this.#quiet("browsingContext.stopScreencast", { screencast });
    }
    for (const context of [...this.#prompts.keys()]) {
      if (this.#owner(context) === agent) await this.#quiet("browsingContext.handleUserPrompt", { context, accept: false });
    }
    for (const [context, owner] of [...this.#owners]) {
      if (owner === agent) await this.#quiet("browsingContext.close", { context, promptUnload: false });
    }
  }
  // An event from Firefox.
  event(message) {
    const method = message?.method;
    const params = message?.params;
    const context = params?.context;
    if (typeof context !== "string") return;
    switch (method) {
      case CONTEXT_CREATED:
        this.#onCreated(params);
        return;
      case CONTEXT_DESTROYED:
        this.#onDestroyed(params);
        return;
      case PROMPT_OPENED:
        this.#prompts.set(context, params);
        this.#notify(method, params);
        return;
      case PROMPT_CLOSED:
        this.#prompts.delete(context);
        this.#notify(method, params);
        return;
      case DOWNLOAD_BEGIN:
      case DOWNLOAD_END:
        this.#notify(method, params);
        return;
      default:
        return;
    }
  }
  // Top-level tabs that belong to the user. Empty in headless mode.
  userTabs(contexts = []) {
    if (!this.#started || this.#headless) return [];
    return contexts.filter((info) => {
      if (this.#owner(info.context) !== void 0) return false;
      return !(this.#startup.has(info.context) && info.url === "about:blank");
    });
  }
  async #dispatch(agent, command) {
    const method = command?.method;
    const params = command?.params ?? {};
    if (!this.#started) throw connectionLost();
    if (!this.#agents.has(agent)) throw sessionClosed();
    if (!COMMANDS.has(method)) throw unknownCommand(String(method));
    if (!isPlainObject(params)) throw invalidArgument("params");
    if (method !== "browsingContext.create") {
      for (const key of Object.keys(params)) {
        if (key === "userContexts" || key.startsWith("moz:")) throw invalidArgument(key);
      }
    }
    if (OWN_CONTEXT_COMMANDS.has(method)) {
      this.#requireOwned(agent, params.context);
      return this.#call(method, { ...params });
    }
    switch (method) {
      case "browsingContext.getTree":
        return this.#getTree(agent, params);
      case "browsingContext.create":
        return this.#create(agent);
      case "browsingContext.close":
        this.#requireOwned(agent, params.context);
        return this.#call(method, { context: params.context, promptUnload: false });
      case "browsingContext.activate":
        this.#requireOwned(agent, params.context);
        return this.#activate(agent, params);
      case "browsingContext.startScreencast":
        this.#requireOwned(agent, params.context);
        return this.#startScreencast(agent, params);
      case "browsingContext.stopScreencast":
        return this.#stopScreencast(agent, params);
      case "script.evaluate":
      case "script.callFunction":
        return this.#script(agent, method, params);
      case "session.subscribe":
        return this.#subscribe(agent, params);
      case "session.unsubscribe":
        return this.#unsubscribe(agent, params);
      default:
        throw unknownCommand(String(method));
    }
  }
  async #getTree(agent, params) {
    if (params.root !== void 0) this.#requireOwned(agent, params.root);
    const result = await this.#call("browsingContext.getTree", { ...params });
    const contexts = (result?.contexts ?? []).filter((info) => this.#owner(info.context) === agent);
    return { ...result, contexts };
  }
  #create(agent) {
    return this.#enqueue(
      agent,
      "browsingContext.create",
      () => this.#call("browsingContext.create", { type: "window", background: true }),
      (late) => this.#quiet("browsingContext.close", { context: late?.context, promptUnload: false })
    ).then(async (result) => {
      const context = result?.context;
      if (typeof context !== "string") return result;
      if (!this.#agents.has(agent)) {
        await this.#quiet("browsingContext.close", { context, promptUnload: false });
        throw sessionClosed();
      }
      this.#owners.set(context, agent);
      const created = this.#created.get(context);
      if (created) this.#deliver(agent, CONTEXT_CREATED, context, created);
      return result;
    });
  }
  #activate(agent, params) {
    return this.#enqueue(agent, "browsingContext.activate", async (entry) => {
      const tree = await this.#call("browsingContext.getTree", { maxDepth: 0 });
      if (entry.done) return {};
      const contexts = tree?.contexts ?? [];
      const info = contexts.find((c) => c.context === params.context);
      const window = info?.clientWindow;
      const shared = window === void 0 || contexts.filter((c) => c.clientWindow === window).length > 1;
      if (!shared) return {};
      return this.#call("browsingContext.activate", { ...params });
    });
  }
  async #startScreencast(agent, params) {
    const result = await this.#call("browsingContext.startScreencast", { ...params });
    const screencast = result?.screencast;
    if (typeof screencast !== "string") return result;
    if (!this.#agents.has(agent)) {
      await this.#quiet("browsingContext.stopScreencast", { screencast });
      throw sessionClosed();
    }
    this.#screencasts.set(screencast, agent);
    return result;
  }
  async #stopScreencast(agent, params) {
    if (this.#screencasts.get(params.screencast) !== agent) throw noSuchFrame();
    const result = await this.#call("browsingContext.stopScreencast", { ...params });
    this.#screencasts.delete(params.screencast);
    return result;
  }
  #script(agent, method, params) {
    const target = params.target;
    if (!isPlainObject(target)) throw noSuchFrame();
    if ("realm" in target) throw invalidArgument("target.realm");
    this.#requireOwned(agent, target.context);
    return this.#call(method, { ...params });
  }
  async #subscribe(agent, params) {
    for (const key of Object.keys(params)) {
      if (!SUBSCRIBE_PARAMS.has(key)) throw invalidArgument(key);
    }
    const { events } = params;
    if (!Array.isArray(events) || !events.every((name) => typeof name === "string")) throw invalidArgument("events");
    for (const name of events) {
      if (!EVENTS.includes(name)) throw invalidArgument(name);
    }
    let contexts = null;
    if (params.contexts !== void 0) {
      if (!Array.isArray(params.contexts)) throw invalidArgument("contexts");
      for (const context of params.contexts) this.#requireOwned(agent, context);
      contexts = new Set(params.contexts);
    }
    const sub = { id: (0, import_node_crypto.randomUUID)(), events: new Set(events), contexts, pending: this.#openFor(agent, events, contexts) };
    this.#record(agent).subs.push(sub);
    setTimeout(() => this.#replay(agent, sub), this.#replayDelayMs);
    return { subscription: sub.id };
  }
  #unsubscribe(agent, params) {
    for (const key of Object.keys(params)) {
      if (key !== "subscriptions") throw invalidArgument(key);
    }
    const ids = params.subscriptions;
    if (!Array.isArray(ids)) throw invalidArgument("subscriptions");
    const rec = this.#record(agent);
    for (const id of ids) {
      if (!rec.subs.some((sub) => sub.id === id)) throw invalidArgument("subscriptions");
    }
    rec.subs = rec.subs.filter((sub) => !ids.includes(sub.id));
    return {};
  }
  #onCreated(params) {
    const context = params.context;
    const parent = params.parent ?? null;
    this.#created.set(context, params);
    this.#parent.set(context, parent);
    if (parent === null && typeof params.originalOpener === "string") {
      const opener = this.#owner(params.originalOpener);
      if (opener !== void 0) this.#owners.set(context, opener);
    }
    const owner = this.#owner(context);
    if (owner === void 0) return;
    if (!this.#agents.has(owner)) {
      if (parent === null) void this.#quiet("browsingContext.close", { context, promptUnload: false });
      return;
    }
    this.#deliver(owner, CONTEXT_CREATED, context, params);
  }
  #onDestroyed(params) {
    const context = params.context;
    const owner = this.#owner(context);
    if (owner !== void 0) this.#deliver(owner, CONTEXT_DESTROYED, context, params);
    this.#forget(context);
  }
  #notify(method, params) {
    const owner = this.#owner(params.context);
    if (owner !== void 0) this.#deliver(owner, method, params.context, params);
  }
  #deliver(agent, method, context, params) {
    const rec = this.#agents.get(agent);
    if (!rec?.emit) return;
    const subs = rec.subs.filter((sub) => wants(sub, method, context));
    if (subs.length === 0) return;
    for (const sub of subs) sub.pending.get(method)?.delete(context);
    rec.emit({ type: "event", method, params });
  }
  // The tabs and dialogs that a new subscription has to receive: the agent's open ones at this moment.
  #openFor(agent, events, contexts) {
    const mine = (context) => this.#owner(context) === agent && (contexts === null || contexts.has(context));
    const pending = /* @__PURE__ */ new Map();
    if (events.includes(CONTEXT_CREATED)) pending.set(CONTEXT_CREATED, new Set([...this.#created.keys()].filter(mine)));
    if (events.includes(PROMPT_OPENED)) pending.set(PROMPT_OPENED, new Set([...this.#prompts.keys()].filter(mine)));
    return pending;
  }
  // Sends the open tabs and frames that a new subscription has not received live, parents first, then open dialogs.
  #replay(agent, sub) {
    const rec = this.#agents.get(agent);
    if (!rec?.emit || !rec.subs.includes(sub)) return;
    const emit = rec.emit;
    for (const method of [CONTEXT_CREATED, PROMPT_OPENED]) {
      const open = sub.pending.get(method);
      if (!open) continue;
      const contexts = [...open].sort((a, b) => this.#depth(a) - this.#depth(b));
      for (const context of contexts) {
        const params = method === CONTEXT_CREATED ? this.#created.get(context) : this.#prompts.get(context);
        if (params && this.#owner(context) === agent) emit({ type: "event", method, params });
      }
    }
  }
  // Forgets a context and its frames. Used after contextDestroyed has been sent to the owner.
  // Recordings stay with their agent until stopScreencast or dropAgent.
  #forget(context) {
    const dead = /* @__PURE__ */ new Set([context]);
    let grew;
    do {
      grew = false;
      for (const [child, parent] of this.#parent) {
        if (dead.has(parent) && !dead.has(child)) {
          dead.add(child);
          grew = true;
        }
      }
    } while (grew);
    for (const id of dead) {
      this.#parent.delete(id);
      this.#owners.delete(id);
      this.#created.delete(id);
      this.#prompts.delete(id);
      this.#startup.delete(id);
    }
  }
  #requireOwned(agent, context) {
    if (this.#owner(context) !== agent) throw noSuchFrame();
  }
  #record(agent) {
    const rec = this.#agents.get(agent);
    if (!rec) throw new Error(`lanes: unknown agent ${agent}`);
    return rec;
  }
  #owner(context) {
    if (typeof context !== "string") return void 0;
    return this.#owners.get(this.#top(context));
  }
  #top(context) {
    let current = context;
    for (let steps = this.#parent.size; steps > 0; steps--) {
      const parent = this.#parent.get(current);
      if (!parent) return current;
      current = parent;
    }
    return current;
  }
  #depth(context) {
    let depth = 0;
    let parent = this.#parent.get(context);
    for (let steps = this.#parent.size; parent && steps > 0; steps--) {
      depth++;
      parent = this.#parent.get(parent);
    }
    return depth;
  }
  #clearState() {
    this.#parent.clear();
    this.#owners.clear();
    this.#created.clear();
    this.#prompts.clear();
    this.#startup.clear();
    this.#screencasts.clear();
  }
  // One job for Firefox at a time. The limit counts from the moment the job enters the queue; a job
  // whose limit passes before it starts is never sent. A job that is still running at its limit
  // frees the queue; if it answers later, a context it created is closed.
  #enqueue(agent, method, job, onLate = null) {
    return new Promise((resolve, reject) => {
      const entry = {
        agent,
        method,
        job,
        onLate,
        gen: this.#gen,
        deadline: performance.now() + this.#queueTimeoutMs,
        done: false,
        resolve,
        reject,
        timer: null
      };
      entry.timer = setTimeout(() => this.#expire(entry), this.#queueTimeoutMs);
      this.#queue.push(entry);
      this.#pump();
    });
  }
  #pump() {
    while (this.#current === null && this.#queue.length > 0) {
      const entry = this.#queue.shift();
      if (entry.done) continue;
      if (performance.now() >= entry.deadline) {
        this.#reject(entry, timedOut(entry.method, this.#queueTimeoutMs));
        continue;
      }
      this.#current = entry;
      this.#run(entry);
    }
  }
  #run(entry) {
    let pending;
    try {
      pending = Promise.resolve(entry.job(entry));
    } catch (error) {
      pending = Promise.reject(error);
    }
    pending.then(
      (result) => this.#settle(entry, null, result),
      (error) => this.#settle(entry, error, void 0)
    );
  }
  #settle(entry, error, result) {
    if (this.#current === entry) this.#current = null;
    if (entry.done) {
      if (!error && entry.onLate && entry.gen === this.#gen) void entry.onLate(result);
    } else {
      entry.done = true;
      clearTimeout(entry.timer);
      if (error) entry.reject(error);
      else entry.resolve(result);
    }
    this.#pump();
  }
  #expire(entry) {
    if (entry.done) return;
    this.#queue = this.#queue.filter((other) => other !== entry);
    if (this.#current === entry) this.#current = null;
    this.#reject(entry, timedOut(entry.method, this.#queueTimeoutMs));
    this.#pump();
  }
  #reject(entry, error) {
    if (entry.done) return;
    entry.done = true;
    clearTimeout(entry.timer);
    entry.reject(error);
  }
  // A cleanup command with the same limit as the queued jobs. If Firefox does not answer in time, the caller goes on.
  async #quiet(method, params) {
    if (method === "browsingContext.close" && typeof params?.context !== "string") return;
    let timer;
    const limit = new Promise((resolve) => {
      timer = setTimeout(resolve, this.#queueTimeoutMs);
    });
    try {
      await Promise.race([this.#call(method, params), limit]);
    } catch {
    } finally {
      clearTimeout(timer);
    }
  }
};

// scripts/firefox-hub/hub.mjs
var OPS = /* @__PURE__ */ new Set(["register", "marionette", "bidi", "shutdown"]);
var LANE_EVENTS = [
  "browsingContext.contextCreated",
  "browsingContext.contextDestroyed",
  "browsingContext.userPromptOpened",
  "browsingContext.userPromptClosed"
];
var DOWNLOAD_EVENTS = ["browsingContext.downloadWillBegin", "browsingContext.downloadEnd"];
var STATE_CHECK_MS = 5e3;
var CLOSE_MS = 2e3;
var MAX_PAYLOAD2 = 536870912;
var LOST2 = "omc-browser: the connection to Firefox was lost";
var SESSION_BUSY = "Maximum number of active sessions";
var isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
var settled = (promise) => promise ? promise.then(() => {
}, () => {
}) : void 0;
function lostError() {
  return Object.assign(new Error(LOST2), { code: "unknown error" });
}
function liveHub(state) {
  return isAlive(state.pid) && compareStartIdentity(state.pid, state.start) !== "other";
}
function terminateFirefox(pid) {
  if (!isAlive(pid)) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
  }
}
function notAnswering(pid) {
  return new Error(`omc-browser: Firefox pid ${pid} does not answer; close it and retry`);
}
function tokenMatches(given, token) {
  if (typeof given !== "string") return false;
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && (0, import_node_crypto2.timingSafeEqual)(a, b);
}
function validRegister(line) {
  return Number.isInteger(line.wsPort) && typeof line.headless === "boolean" && (line.firefoxPath === null || typeof line.firefoxPath === "string");
}
function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
}
async function startHub({
  dataDir,
  statePath,
  idleMs: idleMs2 = 6e4,
  userTabPollMs = 5e3,
  sessionLimitMs = SESSION_LIMIT_MS,
  adopt = adoptFirefox,
  launch = launchFirefox,
  onExit
}) {
  const token = (0, import_node_crypto2.randomBytes)(32).toString("hex");
  const agents = /* @__PURE__ */ new Map();
  const connections = /* @__PURE__ */ new Set();
  const drops = /* @__PURE__ */ new Set();
  const bidiAgents = /* @__PURE__ */ new WeakMap();
  let firefox = null;
  const lanes = new Lanes({
    send: (method, params) => firefox ? firefox.send(method, params) : Promise.reject(lostError())
  });
  let starting = null;
  let startingHeadless = null;
  const rescues = /* @__PURE__ */ new Set();
  let closing = null;
  let closingPid = null;
  let idleTimer = null;
  let idleEpoch = 0;
  let stateTimer = null;
  let stopped = false;
  const httpServer = import_node_http.default.createServer();
  httpServer.on("request", (request, response) => {
    response.writeHead(403, { Connection: "close" });
    response.end();
  });
  const wss = new import_websocket_server.default({ noServer: true, maxPayload: MAX_PAYLOAD2 });
  httpServer.on("upgrade", (request, socket, head) => {
    const agent = bidiAgents.get(socket);
    const path = agent?.session?.path;
    if (!agent || !path || request.url !== path || agent.bidi || request.headers.origin !== void 0) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => bidiConnection(agent, ws));
  });
  const server = import_node_net2.default.createServer((socket) => {
    connections.add(socket);
    socket.on("close", () => connections.delete(socket));
    void accept(socket);
  });
  async function accept(socket) {
    let read;
    try {
      read = await readLine(socket);
    } catch {
      return;
    }
    socket.on("error", () => socket.destroy());
    route(socket, read.value, read.rest);
  }
  function reject(socket, error) {
    sendLine(socket, { ok: false, error });
    socket.end();
    closeAfterReply(socket);
  }
  function closeAfterReply(socket) {
    socket.resume();
    const timer = setTimeout(() => socket.destroy(), CLOSE_MS);
    timer.unref();
    socket.once("close", () => clearTimeout(timer));
  }
  function route(socket, line, rest) {
    if (!isObject(line) || !tokenMatches(line.token, token)) return reject(socket, "auth");
    if (line.op !== "shutdown" && line.protocol !== HUB_PROTOCOL) return reject(socket, "protocol");
    if (!OPS.has(line.op)) return reject(socket, "op");
    if (line.op === "shutdown") return shutdown(socket);
    if (line.op === "register") {
      if (!validRegister(line)) return reject(socket, "op");
      return register(socket, line);
    }
    const agent = agents.get(line.agent);
    if (!agent) return reject(socket, "agent");
    sendLine(socket, { ok: true });
    if (rest.length > 0) socket.unshift(rest);
    if (line.op === "marionette") {
      agent.sockets.add(socket);
      serveAgentSocket(agent, socket);
    } else {
      bidiAgents.set(socket, agent);
      httpServer.emit("connection", socket);
    }
    socket.resume();
  }
  function register(socket, line) {
    cancelIdle();
    const agent = {
      id: (0, import_node_crypto2.randomBytes)(16).toString("hex"),
      wsPort: line.wsPort,
      headless: line.headless,
      firefoxPath: line.firefoxPath,
      session: null,
      bidi: null,
      sockets: /* @__PURE__ */ new Set()
    };
    agents.set(agent.id, agent);
    lanes.addAgent(agent.id);
    const known = closing ? null : firefox ? Boolean(firefox.headless) : startingHeadless;
    const warning = known !== null && known !== agent.headless ? `Firefox already runs for this profile with headless=${known}; this session uses it as it is` : null;
    sendLine(socket, { ok: true, agent: agent.id, warning });
    socket.on("close", () => dropAgent(agent));
    socket.resume();
  }
  function shutdown(socket) {
    if (agents.size > 0 || closing || starting || rescues.size > 0) return reject(socket, "busy");
    stop(socket);
    socket.end(`${JSON.stringify({ ok: true })}
`, () => onExit(0));
  }
  function dropAgent(agent) {
    if (agents.get(agent.id) !== agent) return;
    agents.delete(agent.id);
    dropSession(agent);
    for (const socket of agent.sockets) socket.destroy();
    const drop = lanes.dropAgent(agent.id).catch(() => {
    });
    drops.add(drop);
    void drop.then(() => drops.delete(drop));
    if (agents.size === 0) scheduleIdle(idleMs2);
  }
  function dropSession(agent) {
    const session = agent.session;
    const ws = agent.bidi;
    agent.session = null;
    agent.bidi = null;
    lanes.detach(agent.id);
    ws?.close();
    return session;
  }
  function serveAgentSocket(agent, socket) {
    serveMarionette(socket, {
      onNewSession: () => newSession(agent, socket),
      onDeleteSession: () => {
        if (agent.session?.marionette === socket) dropSession(agent);
      },
      onClose: () => {
        agent.sockets.delete(socket);
        if (agent.session?.marionette === socket) dropSession(agent);
      }
    });
  }
  async function newSession(agent, socket) {
    if (agent.session) throw new Error(SESSION_BUSY);
    const pending = { marionette: socket, path: null };
    agent.session = pending;
    let fx;
    try {
      fx = await ensureFirefox(agent);
    } catch (error) {
      if (agent.session === pending) agent.session = null;
      throw error;
    }
    if (agent.session !== pending) throw new Error("the session was closed before Firefox was ready");
    pending.path = `/session/${(0, import_node_crypto2.randomBytes)(16).toString("hex")}`;
    return {
      sessionId: fx.sessionId,
      capabilities: { ...fx.capabilities, webSocketUrl: `ws://127.0.0.1:${agent.wsPort}${pending.path}` }
    };
  }
  function bidiConnection(agent, ws) {
    agent.bidi = ws;
    lanes.attach(agent.id, (event) => {
      if (agent.bidi === ws && ws.readyState === import_websocket.default.OPEN) ws.send(JSON.stringify(event));
    });
    ws.on("message", (data) => {
      let command;
      try {
        command = JSON.parse(data.toString());
      } catch {
        ws.close();
        return;
      }
      void lanes.handle(agent.id, command).then((reply) => {
        if (ws.readyState === import_websocket.default.OPEN) ws.send(JSON.stringify(reply));
      });
    });
    ws.on("close", () => {
      if (agent.bidi !== ws) return;
      agent.bidi = null;
      lanes.detach(agent.id);
    });
    ws.on("error", () => {
    });
  }
  async function ensureFirefox(agent) {
    for (; ; ) {
      if (closing) {
        const pid = closingPid;
        if (!await closing) throw notAnswering(pid);
        continue;
      }
      if (firefox) return firefox;
      if (!starting) begin(() => bringUp(agent));
      await starting;
    }
  }
  function begin(task) {
    const run = task().finally(() => {
      if (starting === run) starting = null;
    });
    starting = run;
    return run;
  }
  function track(task) {
    rescues.add(task);
    void task.then(() => rescues.delete(task));
  }
  async function bringUp(agent) {
    const running2 = firefoxRunning(dataDir);
    if (running2 || process.platform === "darwin") {
      let taken = null;
      try {
        taken = await adopt({ dataDir });
      } catch (error) {
        if (running2) throw error;
        console.error(`omc-browser: no Firefox was taken over: ${error.message}`);
      }
      if (taken) {
        await setUp(taken, false);
        return taken;
      }
    }
    startingHeadless = agent.headless;
    let fx;
    try {
      fx = await launch({ dataDir, firefoxPath: agent.firefoxPath, headless: agent.headless });
    } catch (error) {
      if (error.rescue) track(error.rescue);
      throw error;
    } finally {
      startingHeadless = null;
    }
    await setUp(fx, true);
    return fx;
  }
  async function prepare(fx, launched) {
    await fx.send("session.subscribe", { events: LANE_EVENTS });
    try {
      await fx.send("session.subscribe", { events: DOWNLOAD_EVENTS });
    } catch (error) {
      console.error(`omc-browser: download events are not reported: ${error.message}`);
    }
    let tree = await fx.send("browsingContext.getTree", {});
    if (!launched && fx.headless) {
      await fx.send("browsingContext.create", { type: "window", background: true });
      for (const info of tree.contexts) {
        await fx.send("browsingContext.close", { context: info.context, promptUnload: false }).catch((error) => {
          console.error(`omc-browser: could not close an old tab: ${error.message}`);
        });
      }
      tree = await fx.send("browsingContext.getTree", {});
    }
    return tree;
  }
  async function setUp(fx, launched) {
    const queued = [];
    let live = false;
    fx.onEvent((message) => {
      if (!live) queued.push(message);
      else if (firefox === fx) lanes.event(message);
    });
    fx.onClose(() => {
      if (firefox === fx) lost();
    });
    try {
      const tree = await limited(prepare(fx, launched), sessionLimitMs);
      live = true;
      firefox = fx;
      lanes.start({ contexts: tree.contexts, headless: fx.headless, launched });
      for (const message of queued) lanes.event(message);
    } catch (error) {
      if (launched || fx.headless) {
        const quit = await fx.quit();
        if (!quit && launched && fx.headless) terminateFirefox(fx.pid);
      } else {
        await fx.endSession();
      }
      fx.close();
      throw error;
    }
  }
  function lost() {
    firefox = null;
    lanes.reset();
    for (const agent of agents.values()) {
      if (agent.session?.path) dropSession(agent).marionette.destroy();
    }
  }
  function cancelIdle() {
    clearTimeout(idleTimer);
    idleTimer = null;
    idleEpoch++;
  }
  function scheduleIdle(ms) {
    if (stopped) return;
    clearTimeout(idleTimer);
    const epoch = ++idleEpoch;
    idleTimer = setTimeout(() => void checkIdle(epoch), ms);
  }
  async function checkIdle(epoch) {
    await settled(starting);
    await Promise.all([...drops, ...rescues]);
    const stale = () => epoch !== idleEpoch || agents.size > 0 || closing !== null || stopped;
    if (stale()) return;
    const fx = firefox;
    if (fx) {
      let answered = true;
      const tree = await limited(
        fx.send("browsingContext.getTree", {}).catch(() => null),
        sessionLimitMs
      ).catch(() => {
        answered = false;
        return null;
      });
      if (stale()) return;
      if (!answered) {
        fx.close();
        exitNow();
        return;
      }
      if (firefox !== fx || tree === null || lanes.userTabs(tree.contexts).length > 0) {
        scheduleIdle(userTabPollMs);
        return;
      }
      stopFirefox(fx);
      return;
    }
    exitNow();
  }
  function stopFirefox(fx) {
    closingPid = fx.pid;
    closing = fx.quit().then((answered) => {
      closing = null;
      if (answered) {
        if (firefox === fx) {
          firefox = null;
          lanes.reset();
        }
        if (agents.size === 0) exitNow();
      } else {
        console.error(notAnswering(fx.pid).message);
        if (agents.size === 0) scheduleIdle(idleMs2);
      }
      return answered;
    });
  }
  function exitNow() {
    if (stopped) return;
    stop();
    onExit(0);
  }
  function stop(keep = null) {
    stopped = true;
    cancelIdle();
    clearInterval(stateTimer);
    if (readHubState(statePath)?.pid === process.pid) (0, import_node_fs5.rmSync)(statePath, { force: true });
    server.close();
    for (const socket of connections) if (socket !== keep) socket.destroy();
  }
  const state = {
    protocol: HUB_PROTOCOL,
    pid: process.pid,
    start: startTimeOf(process.pid) ?? "",
    port: 0,
    token
  };
  const previous = readHubState(statePath);
  if (previous && liveHub(previous)) {
    throw new Error(`omc-browser: another Firefox hub (pid ${previous.pid}) serves ${dataDir}`);
  }
  await listen(server);
  state.port = server.address().port;
  server.on("error", (error) => console.error(`omc-browser: the Firefox hub listener failed: ${error.message}`));
  let adopted = null;
  try {
    adopted = await adopt({ dataDir });
  } catch (error) {
    console.error(`omc-browser: the running Firefox was not taken over: ${error.message}`);
  }
  writeHubState(statePath, state);
  stateTimer = setInterval(() => {
    if ((0, import_node_fs5.existsSync)(statePath)) return;
    try {
      writeHubState(statePath, state);
    } catch (error) {
      console.error(`omc-browser: could not write the Firefox hub state: ${error.message}`);
    }
  }, STATE_CHECK_MS);
  if (adopted) {
    begin(
      () => setUp(adopted, false).catch((error) => {
        console.error(`omc-browser: the adopted Firefox could not be set up: ${error.message}`);
      })
    );
  }
  scheduleIdle(idleMs2);
  return { port: state.port, token };
}

// scripts/firefox-hub/entry.mjs
function fail(message) {
  console.error(message);
  process.exit(1);
}
hardenWindowsExeSearch();
process.on("SIGHUP", () => {
});
var flag = process.argv.indexOf("--profile");
var profile = flag >= 0 ? process.argv[flag + 1] : void 0;
if (!profile) fail("omc-browser: the Firefox hub needs --profile <name>");
var idleText = process.env.OMC_FIREFOX_HUB_IDLE_MS;
var idleMs = idleText === void 0 ? void 0 : Number(idleText);
if (idleMs !== void 0 && !(idleMs > 0)) fail("omc-browser: OMC_FIREFOX_HUB_IDLE_MS must be a positive number of milliseconds");
startHub({
  dataDir: browserDataDir(profile),
  statePath: hubPaths(profile).state,
  idleMs,
  onExit: (code) => process.exit(code)
}).catch((error) => fail(error.message));
