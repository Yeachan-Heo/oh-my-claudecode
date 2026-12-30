
if (process.platform === 'win32') {
  for (const key of Object.keys(process.env)) {
    if (key.toUpperCase() === 'NODEFAULTCURRENTDIRECTORYINEXEPATH') delete process.env[key];
  }
  process.env.NoDefaultCurrentDirectoryInExePath = '1';
}

const importMetaUrl = require("url").pathToFileURL(__filename);

// Resolve global npm modules for native package imports
try {
  var _cp = require('child_process');
  var _Module = require('module');
  var _globalRoot = _cp.execSync('npm root -g', { encoding: 'utf8', timeout: 5000, windowsHide: true }).trim();
  if (_globalRoot) {
    var _sep = process.platform === 'win32' ? ';' : ':';
    process.env.NODE_PATH = _globalRoot + (process.env.NODE_PATH ? _sep + process.env.NODE_PATH : '');
    _Module._initPaths();
  }
} catch (_e) { /* npm not available - native modules will gracefully degrade */ }

"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __esm = (fn, res) => function __init() {
  return fn && (res = (0, fn[__getOwnPropNames(fn)[0]])(fn = 0)), res;
};
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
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

// scripts/lib/regular-file.mjs
var init_regular_file = __esm({
  "scripts/lib/regular-file.mjs"() {
    "use strict";
  }
});

// node_modules/zod/v3/helpers/util.js
var util, objectUtil, ZodParsedType, getParsedType;
var init_util = __esm({
  "node_modules/zod/v3/helpers/util.js"() {
    (function(util2) {
      util2.assertEqual = (_) => {
      };
      function assertIs(_arg) {
      }
      util2.assertIs = assertIs;
      function assertNever(_x) {
        throw new Error();
      }
      util2.assertNever = assertNever;
      util2.arrayToEnum = (items) => {
        const obj = {};
        for (const item of items) {
          obj[item] = item;
        }
        return obj;
      };
      util2.getValidEnumValues = (obj) => {
        const validKeys = util2.objectKeys(obj).filter((k) => typeof obj[obj[k]] !== "number");
        const filtered = {};
        for (const k of validKeys) {
          filtered[k] = obj[k];
        }
        return util2.objectValues(filtered);
      };
      util2.objectValues = (obj) => {
        return util2.objectKeys(obj).map(function(e) {
          return obj[e];
        });
      };
      util2.objectKeys = typeof Object.keys === "function" ? (obj) => Object.keys(obj) : (object) => {
        const keys = [];
        for (const key in object) {
          if (Object.prototype.hasOwnProperty.call(object, key)) {
            keys.push(key);
          }
        }
        return keys;
      };
      util2.find = (arr, checker) => {
        for (const item of arr) {
          if (checker(item))
            return item;
        }
        return void 0;
      };
      util2.isInteger = typeof Number.isInteger === "function" ? (val) => Number.isInteger(val) : (val) => typeof val === "number" && Number.isFinite(val) && Math.floor(val) === val;
      function joinValues(array, separator = " | ") {
        return array.map((val) => typeof val === "string" ? `'${val}'` : val).join(separator);
      }
      util2.joinValues = joinValues;
      util2.jsonStringifyReplacer = (_, value) => {
        if (typeof value === "bigint") {
          return value.toString();
        }
        return value;
      };
    })(util || (util = {}));
    (function(objectUtil2) {
      objectUtil2.mergeShapes = (first, second) => {
        return {
          ...first,
          ...second
          // second overwrites first
        };
      };
    })(objectUtil || (objectUtil = {}));
    ZodParsedType = util.arrayToEnum([
      "string",
      "nan",
      "number",
      "integer",
      "float",
      "boolean",
      "date",
      "bigint",
      "symbol",
      "function",
      "undefined",
      "null",
      "array",
      "object",
      "unknown",
      "promise",
      "void",
      "never",
      "map",
      "set"
    ]);
    getParsedType = (data) => {
      const t = typeof data;
      switch (t) {
        case "undefined":
          return ZodParsedType.undefined;
        case "string":
          return ZodParsedType.string;
        case "number":
          return Number.isNaN(data) ? ZodParsedType.nan : ZodParsedType.number;
        case "boolean":
          return ZodParsedType.boolean;
        case "function":
          return ZodParsedType.function;
        case "bigint":
          return ZodParsedType.bigint;
        case "symbol":
          return ZodParsedType.symbol;
        case "object":
          if (Array.isArray(data)) {
            return ZodParsedType.array;
          }
          if (data === null) {
            return ZodParsedType.null;
          }
          if (data.then && typeof data.then === "function" && data.catch && typeof data.catch === "function") {
            return ZodParsedType.promise;
          }
          if (typeof Map !== "undefined" && data instanceof Map) {
            return ZodParsedType.map;
          }
          if (typeof Set !== "undefined" && data instanceof Set) {
            return ZodParsedType.set;
          }
          if (typeof Date !== "undefined" && data instanceof Date) {
            return ZodParsedType.date;
          }
          return ZodParsedType.object;
        default:
          return ZodParsedType.unknown;
      }
    };
  }
});

// node_modules/zod/v3/ZodError.js
var ZodIssueCode, quotelessJson, ZodError;
var init_ZodError = __esm({
  "node_modules/zod/v3/ZodError.js"() {
    init_util();
    ZodIssueCode = util.arrayToEnum([
      "invalid_type",
      "invalid_literal",
      "custom",
      "invalid_union",
      "invalid_union_discriminator",
      "invalid_enum_value",
      "unrecognized_keys",
      "invalid_arguments",
      "invalid_return_type",
      "invalid_date",
      "invalid_string",
      "too_small",
      "too_big",
      "invalid_intersection_types",
      "not_multiple_of",
      "not_finite"
    ]);
    quotelessJson = (obj) => {
      const json = JSON.stringify(obj, null, 2);
      return json.replace(/"([^"]+)":/g, "$1:");
    };
    ZodError = class _ZodError extends Error {
      get errors() {
        return this.issues;
      }
      constructor(issues) {
        super();
        this.issues = [];
        this.addIssue = (sub) => {
          this.issues = [...this.issues, sub];
        };
        this.addIssues = (subs = []) => {
          this.issues = [...this.issues, ...subs];
        };
        const actualProto = new.target.prototype;
        if (Object.setPrototypeOf) {
          Object.setPrototypeOf(this, actualProto);
        } else {
          this.__proto__ = actualProto;
        }
        this.name = "ZodError";
        this.issues = issues;
      }
      format(_mapper) {
        const mapper = _mapper || function(issue) {
          return issue.message;
        };
        const fieldErrors = { _errors: [] };
        const processError = (error) => {
          for (const issue of error.issues) {
            if (issue.code === "invalid_union") {
              issue.unionErrors.map(processError);
            } else if (issue.code === "invalid_return_type") {
              processError(issue.returnTypeError);
            } else if (issue.code === "invalid_arguments") {
              processError(issue.argumentsError);
            } else if (issue.path.length === 0) {
              fieldErrors._errors.push(mapper(issue));
            } else {
              let curr = fieldErrors;
              let i = 0;
              while (i < issue.path.length) {
                const el = issue.path[i];
                const terminal = i === issue.path.length - 1;
                if (!terminal) {
                  curr[el] = curr[el] || { _errors: [] };
                } else {
                  curr[el] = curr[el] || { _errors: [] };
                  curr[el]._errors.push(mapper(issue));
                }
                curr = curr[el];
                i++;
              }
            }
          }
        };
        processError(this);
        return fieldErrors;
      }
      static assert(value) {
        if (!(value instanceof _ZodError)) {
          throw new Error(`Not a ZodError: ${value}`);
        }
      }
      toString() {
        return this.message;
      }
      get message() {
        return JSON.stringify(this.issues, util.jsonStringifyReplacer, 2);
      }
      get isEmpty() {
        return this.issues.length === 0;
      }
      flatten(mapper = (issue) => issue.message) {
        const fieldErrors = {};
        const formErrors = [];
        for (const sub of this.issues) {
          if (sub.path.length > 0) {
            const firstEl = sub.path[0];
            fieldErrors[firstEl] = fieldErrors[firstEl] || [];
            fieldErrors[firstEl].push(mapper(sub));
          } else {
            formErrors.push(mapper(sub));
          }
        }
        return { formErrors, fieldErrors };
      }
      get formErrors() {
        return this.flatten();
      }
    };
    ZodError.create = (issues) => {
      const error = new ZodError(issues);
      return error;
    };
  }
});

// node_modules/zod/v3/locales/en.js
var errorMap, en_default;
var init_en = __esm({
  "node_modules/zod/v3/locales/en.js"() {
    init_ZodError();
    init_util();
    errorMap = (issue, _ctx) => {
      let message;
      switch (issue.code) {
        case ZodIssueCode.invalid_type:
          if (issue.received === ZodParsedType.undefined) {
            message = "Required";
          } else {
            message = `Expected ${issue.expected}, received ${issue.received}`;
          }
          break;
        case ZodIssueCode.invalid_literal:
          message = `Invalid literal value, expected ${JSON.stringify(issue.expected, util.jsonStringifyReplacer)}`;
          break;
        case ZodIssueCode.unrecognized_keys:
          message = `Unrecognized key(s) in object: ${util.joinValues(issue.keys, ", ")}`;
          break;
        case ZodIssueCode.invalid_union:
          message = `Invalid input`;
          break;
        case ZodIssueCode.invalid_union_discriminator:
          message = `Invalid discriminator value. Expected ${util.joinValues(issue.options)}`;
          break;
        case ZodIssueCode.invalid_enum_value:
          message = `Invalid enum value. Expected ${util.joinValues(issue.options)}, received '${issue.received}'`;
          break;
        case ZodIssueCode.invalid_arguments:
          message = `Invalid function arguments`;
          break;
        case ZodIssueCode.invalid_return_type:
          message = `Invalid function return type`;
          break;
        case ZodIssueCode.invalid_date:
          message = `Invalid date`;
          break;
        case ZodIssueCode.invalid_string:
          if (typeof issue.validation === "object") {
            if ("includes" in issue.validation) {
              message = `Invalid input: must include "${issue.validation.includes}"`;
              if (typeof issue.validation.position === "number") {
                message = `${message} at one or more positions greater than or equal to ${issue.validation.position}`;
              }
            } else if ("startsWith" in issue.validation) {
              message = `Invalid input: must start with "${issue.validation.startsWith}"`;
            } else if ("endsWith" in issue.validation) {
              message = `Invalid input: must end with "${issue.validation.endsWith}"`;
            } else {
              util.assertNever(issue.validation);
            }
          } else if (issue.validation !== "regex") {
            message = `Invalid ${issue.validation}`;
          } else {
            message = "Invalid";
          }
          break;
        case ZodIssueCode.too_small:
          if (issue.type === "array")
            message = `Array must contain ${issue.exact ? "exactly" : issue.inclusive ? `at least` : `more than`} ${issue.minimum} element(s)`;
          else if (issue.type === "string")
            message = `String must contain ${issue.exact ? "exactly" : issue.inclusive ? `at least` : `over`} ${issue.minimum} character(s)`;
          else if (issue.type === "number")
            message = `Number must be ${issue.exact ? `exactly equal to ` : issue.inclusive ? `greater than or equal to ` : `greater than `}${issue.minimum}`;
          else if (issue.type === "bigint")
            message = `Number must be ${issue.exact ? `exactly equal to ` : issue.inclusive ? `greater than or equal to ` : `greater than `}${issue.minimum}`;
          else if (issue.type === "date")
            message = `Date must be ${issue.exact ? `exactly equal to ` : issue.inclusive ? `greater than or equal to ` : `greater than `}${new Date(Number(issue.minimum))}`;
          else
            message = "Invalid input";
          break;
        case ZodIssueCode.too_big:
          if (issue.type === "array")
            message = `Array must contain ${issue.exact ? `exactly` : issue.inclusive ? `at most` : `less than`} ${issue.maximum} element(s)`;
          else if (issue.type === "string")
            message = `String must contain ${issue.exact ? `exactly` : issue.inclusive ? `at most` : `under`} ${issue.maximum} character(s)`;
          else if (issue.type === "number")
            message = `Number must be ${issue.exact ? `exactly` : issue.inclusive ? `less than or equal to` : `less than`} ${issue.maximum}`;
          else if (issue.type === "bigint")
            message = `BigInt must be ${issue.exact ? `exactly` : issue.inclusive ? `less than or equal to` : `less than`} ${issue.maximum}`;
          else if (issue.type === "date")
            message = `Date must be ${issue.exact ? `exactly` : issue.inclusive ? `smaller than or equal to` : `smaller than`} ${new Date(Number(issue.maximum))}`;
          else
            message = "Invalid input";
          break;
        case ZodIssueCode.custom:
          message = `Invalid input`;
          break;
        case ZodIssueCode.invalid_intersection_types:
          message = `Intersection results could not be merged`;
          break;
        case ZodIssueCode.not_multiple_of:
          message = `Number must be a multiple of ${issue.multipleOf}`;
          break;
        case ZodIssueCode.not_finite:
          message = "Number must be finite";
          break;
        default:
          message = _ctx.defaultError;
          util.assertNever(issue);
      }
      return { message };
    };
    en_default = errorMap;
  }
});

// node_modules/zod/v3/errors.js
function setErrorMap(map) {
  overrideErrorMap = map;
}
function getErrorMap() {
  return overrideErrorMap;
}
var overrideErrorMap;
var init_errors = __esm({
  "node_modules/zod/v3/errors.js"() {
    init_en();
    overrideErrorMap = en_default;
  }
});

// node_modules/zod/v3/helpers/parseUtil.js
function addIssueToContext(ctx, issueData) {
  const overrideMap = getErrorMap();
  const issue = makeIssue({
    issueData,
    data: ctx.data,
    path: ctx.path,
    errorMaps: [
      ctx.common.contextualErrorMap,
      // contextual error map is first priority
      ctx.schemaErrorMap,
      // then schema-bound map if available
      overrideMap,
      // then global override map
      overrideMap === en_default ? void 0 : en_default
      // then global default map
    ].filter((x) => !!x)
  });
  ctx.common.issues.push(issue);
}
var makeIssue, EMPTY_PATH, ParseStatus, INVALID, DIRTY, OK, isAborted, isDirty, isValid, isAsync;
var init_parseUtil = __esm({
  "node_modules/zod/v3/helpers/parseUtil.js"() {
    init_errors();
    init_en();
    makeIssue = (params) => {
      const { data, path: path7, errorMaps, issueData } = params;
      const fullPath = [...path7, ...issueData.path || []];
      const fullIssue = {
        ...issueData,
        path: fullPath
      };
      if (issueData.message !== void 0) {
        return {
          ...issueData,
          path: fullPath,
          message: issueData.message
        };
      }
      let errorMessage3 = "";
      const maps = errorMaps.filter((m) => !!m).slice().reverse();
      for (const map of maps) {
        errorMessage3 = map(fullIssue, { data, defaultError: errorMessage3 }).message;
      }
      return {
        ...issueData,
        path: fullPath,
        message: errorMessage3
      };
    };
    EMPTY_PATH = [];
    ParseStatus = class _ParseStatus {
      constructor() {
        this.value = "valid";
      }
      dirty() {
        if (this.value === "valid")
          this.value = "dirty";
      }
      abort() {
        if (this.value !== "aborted")
          this.value = "aborted";
      }
      static mergeArray(status, results) {
        const arrayValue = [];
        for (const s of results) {
          if (s.status === "aborted")
            return INVALID;
          if (s.status === "dirty")
            status.dirty();
          arrayValue.push(s.value);
        }
        return { status: status.value, value: arrayValue };
      }
      static async mergeObjectAsync(status, pairs) {
        const syncPairs = [];
        for (const pair of pairs) {
          const key = await pair.key;
          const value = await pair.value;
          syncPairs.push({
            key,
            value
          });
        }
        return _ParseStatus.mergeObjectSync(status, syncPairs);
      }
      static mergeObjectSync(status, pairs) {
        const finalObject = {};
        for (const pair of pairs) {
          const { key, value } = pair;
          if (key.status === "aborted")
            return INVALID;
          if (value.status === "aborted")
            return INVALID;
          if (key.status === "dirty")
            status.dirty();
          if (value.status === "dirty")
            status.dirty();
          if (key.value !== "__proto__" && (typeof value.value !== "undefined" || pair.alwaysSet)) {
            finalObject[key.value] = value.value;
          }
        }
        return { status: status.value, value: finalObject };
      }
    };
    INVALID = Object.freeze({
      status: "aborted"
    });
    DIRTY = (value) => ({ status: "dirty", value });
    OK = (value) => ({ status: "valid", value });
    isAborted = (x) => x.status === "aborted";
    isDirty = (x) => x.status === "dirty";
    isValid = (x) => x.status === "valid";
    isAsync = (x) => typeof Promise !== "undefined" && x instanceof Promise;
  }
});

// node_modules/zod/v3/helpers/typeAliases.js
var init_typeAliases = __esm({
  "node_modules/zod/v3/helpers/typeAliases.js"() {
  }
});

// node_modules/zod/v3/helpers/errorUtil.js
var errorUtil;
var init_errorUtil = __esm({
  "node_modules/zod/v3/helpers/errorUtil.js"() {
    (function(errorUtil2) {
      errorUtil2.errToObj = (message) => typeof message === "string" ? { message } : message || {};
      errorUtil2.toString = (message) => typeof message === "string" ? message : message?.message;
    })(errorUtil || (errorUtil = {}));
  }
});

// node_modules/zod/v3/types.js
function processCreateParams(params) {
  if (!params)
    return {};
  const { errorMap: errorMap2, invalid_type_error, required_error, description } = params;
  if (errorMap2 && (invalid_type_error || required_error)) {
    throw new Error(`Can't use "invalid_type_error" or "required_error" in conjunction with custom error map.`);
  }
  if (errorMap2)
    return { errorMap: errorMap2, description };
  const customMap = (iss, ctx) => {
    const { message } = params;
    if (iss.code === "invalid_enum_value") {
      return { message: message ?? ctx.defaultError };
    }
    if (typeof ctx.data === "undefined") {
      return { message: message ?? required_error ?? ctx.defaultError };
    }
    if (iss.code !== "invalid_type")
      return { message: ctx.defaultError };
    return { message: message ?? invalid_type_error ?? ctx.defaultError };
  };
  return { errorMap: customMap, description };
}
function timeRegexSource(args) {
  let secondsRegexSource = `[0-5]\\d`;
  if (args.precision) {
    secondsRegexSource = `${secondsRegexSource}\\.\\d{${args.precision}}`;
  } else if (args.precision == null) {
    secondsRegexSource = `${secondsRegexSource}(\\.\\d+)?`;
  }
  const secondsQuantifier = args.precision ? "+" : "?";
  return `([01]\\d|2[0-3]):[0-5]\\d(:${secondsRegexSource})${secondsQuantifier}`;
}
function timeRegex(args) {
  return new RegExp(`^${timeRegexSource(args)}$`);
}
function datetimeRegex(args) {
  let regex = `${dateRegexSource}T${timeRegexSource(args)}`;
  const opts = [];
  opts.push(args.local ? `Z?` : `Z`);
  if (args.offset)
    opts.push(`([+-]\\d{2}:?\\d{2})`);
  regex = `${regex}(${opts.join("|")})`;
  return new RegExp(`^${regex}$`);
}
function isValidIP(ip, version) {
  if ((version === "v4" || !version) && ipv4Regex.test(ip)) {
    return true;
  }
  if ((version === "v6" || !version) && ipv6Regex.test(ip)) {
    return true;
  }
  return false;
}
function isValidJWT(jwt, alg) {
  if (!jwtRegex.test(jwt))
    return false;
  try {
    const [header] = jwt.split(".");
    if (!header)
      return false;
    const base64 = header.replace(/-/g, "+").replace(/_/g, "/").padEnd(header.length + (4 - header.length % 4) % 4, "=");
    const decoded = JSON.parse(atob(base64));
    if (typeof decoded !== "object" || decoded === null)
      return false;
    if ("typ" in decoded && decoded?.typ !== "JWT")
      return false;
    if (!decoded.alg)
      return false;
    if (alg && decoded.alg !== alg)
      return false;
    return true;
  } catch {
    return false;
  }
}
function isValidCidr(ip, version) {
  if ((version === "v4" || !version) && ipv4CidrRegex.test(ip)) {
    return true;
  }
  if ((version === "v6" || !version) && ipv6CidrRegex.test(ip)) {
    return true;
  }
  return false;
}
function floatSafeRemainder(val, step) {
  const valDecCount = (val.toString().split(".")[1] || "").length;
  const stepDecCount = (step.toString().split(".")[1] || "").length;
  const decCount = valDecCount > stepDecCount ? valDecCount : stepDecCount;
  const valInt = Number.parseInt(val.toFixed(decCount).replace(".", ""));
  const stepInt = Number.parseInt(step.toFixed(decCount).replace(".", ""));
  return valInt % stepInt / 10 ** decCount;
}
function deepPartialify(schema) {
  if (schema instanceof ZodObject) {
    const newShape = {};
    for (const key in schema.shape) {
      const fieldSchema = schema.shape[key];
      newShape[key] = ZodOptional.create(deepPartialify(fieldSchema));
    }
    return new ZodObject({
      ...schema._def,
      shape: () => newShape
    });
  } else if (schema instanceof ZodArray) {
    return new ZodArray({
      ...schema._def,
      type: deepPartialify(schema.element)
    });
  } else if (schema instanceof ZodOptional) {
    return ZodOptional.create(deepPartialify(schema.unwrap()));
  } else if (schema instanceof ZodNullable) {
    return ZodNullable.create(deepPartialify(schema.unwrap()));
  } else if (schema instanceof ZodTuple) {
    return ZodTuple.create(schema.items.map((item) => deepPartialify(item)));
  } else {
    return schema;
  }
}
function mergeValues(a, b) {
  const aType = getParsedType(a);
  const bType = getParsedType(b);
  if (a === b) {
    return { valid: true, data: a };
  } else if (aType === ZodParsedType.object && bType === ZodParsedType.object) {
    const bKeys = util.objectKeys(b);
    const sharedKeys = util.objectKeys(a).filter((key) => bKeys.indexOf(key) !== -1);
    const newObj = { ...a, ...b };
    for (const key of sharedKeys) {
      const sharedValue = mergeValues(a[key], b[key]);
      if (!sharedValue.valid) {
        return { valid: false };
      }
      newObj[key] = sharedValue.data;
    }
    return { valid: true, data: newObj };
  } else if (aType === ZodParsedType.array && bType === ZodParsedType.array) {
    if (a.length !== b.length) {
      return { valid: false };
    }
    const newArray = [];
    for (let index = 0; index < a.length; index++) {
      const itemA = a[index];
      const itemB = b[index];
      const sharedValue = mergeValues(itemA, itemB);
      if (!sharedValue.valid) {
        return { valid: false };
      }
      newArray.push(sharedValue.data);
    }
    return { valid: true, data: newArray };
  } else if (aType === ZodParsedType.date && bType === ZodParsedType.date && +a === +b) {
    return { valid: true, data: a };
  } else {
    return { valid: false };
  }
}
function createZodEnum(values, params) {
  return new ZodEnum({
    values,
    typeName: ZodFirstPartyTypeKind.ZodEnum,
    ...processCreateParams(params)
  });
}
function cleanParams(params, data) {
  const p = typeof params === "function" ? params(data) : typeof params === "string" ? { message: params } : params;
  const p2 = typeof p === "string" ? { message: p } : p;
  return p2;
}
function custom(check, _params = {}, fatal) {
  if (check)
    return ZodAny.create().superRefine((data, ctx) => {
      const r = check(data);
      if (r instanceof Promise) {
        return r.then((r2) => {
          if (!r2) {
            const params = cleanParams(_params, data);
            const _fatal = params.fatal ?? fatal ?? true;
            ctx.addIssue({ code: "custom", ...params, fatal: _fatal });
          }
        });
      }
      if (!r) {
        const params = cleanParams(_params, data);
        const _fatal = params.fatal ?? fatal ?? true;
        ctx.addIssue({ code: "custom", ...params, fatal: _fatal });
      }
      return;
    });
  return ZodAny.create();
}
var ParseInputLazyPath, handleResult, ZodType, cuidRegex, cuid2Regex, ulidRegex, uuidRegex, nanoidRegex, jwtRegex, durationRegex, emailRegex, _emojiRegex, emojiRegex, ipv4Regex, ipv4CidrRegex, ipv6Regex, ipv6CidrRegex, base64Regex, base64urlRegex, dateRegexSource, dateRegex, ZodString, ZodNumber, ZodBigInt, ZodBoolean, ZodDate, ZodSymbol, ZodUndefined, ZodNull, ZodAny, ZodUnknown, ZodNever, ZodVoid, ZodArray, ZodObject, ZodUnion, getDiscriminator, ZodDiscriminatedUnion, ZodIntersection, ZodTuple, ZodRecord, ZodMap, ZodSet, ZodFunction, ZodLazy, ZodLiteral, ZodEnum, ZodNativeEnum, ZodPromise, ZodEffects, ZodOptional, ZodNullable, ZodDefault, ZodCatch, ZodNaN, BRAND, ZodBranded, ZodPipeline, ZodReadonly, late, ZodFirstPartyTypeKind, instanceOfType, stringType, numberType, nanType, bigIntType, booleanType, dateType, symbolType, undefinedType, nullType, anyType, unknownType, neverType, voidType, arrayType, objectType, strictObjectType, unionType, discriminatedUnionType, intersectionType, tupleType, recordType, mapType, setType, functionType, lazyType, literalType, enumType, nativeEnumType, promiseType, effectsType, optionalType, nullableType, preprocessType, pipelineType, ostring, onumber, oboolean, coerce, NEVER;
var init_types = __esm({
  "node_modules/zod/v3/types.js"() {
    init_ZodError();
    init_errors();
    init_errorUtil();
    init_parseUtil();
    init_util();
    ParseInputLazyPath = class {
      constructor(parent, value, path7, key) {
        this._cachedPath = [];
        this.parent = parent;
        this.data = value;
        this._path = path7;
        this._key = key;
      }
      get path() {
        if (!this._cachedPath.length) {
          if (Array.isArray(this._key)) {
            this._cachedPath.push(...this._path, ...this._key);
          } else {
            this._cachedPath.push(...this._path, this._key);
          }
        }
        return this._cachedPath;
      }
    };
    handleResult = (ctx, result) => {
      if (isValid(result)) {
        return { success: true, data: result.value };
      } else {
        if (!ctx.common.issues.length) {
          throw new Error("Validation failed but no issues detected.");
        }
        return {
          success: false,
          get error() {
            if (this._error)
              return this._error;
            const error = new ZodError(ctx.common.issues);
            this._error = error;
            return this._error;
          }
        };
      }
    };
    ZodType = class {
      get description() {
        return this._def.description;
      }
      _getType(input) {
        return getParsedType(input.data);
      }
      _getOrReturnCtx(input, ctx) {
        return ctx || {
          common: input.parent.common,
          data: input.data,
          parsedType: getParsedType(input.data),
          schemaErrorMap: this._def.errorMap,
          path: input.path,
          parent: input.parent
        };
      }
      _processInputParams(input) {
        return {
          status: new ParseStatus(),
          ctx: {
            common: input.parent.common,
            data: input.data,
            parsedType: getParsedType(input.data),
            schemaErrorMap: this._def.errorMap,
            path: input.path,
            parent: input.parent
          }
        };
      }
      _parseSync(input) {
        const result = this._parse(input);
        if (isAsync(result)) {
          throw new Error("Synchronous parse encountered promise.");
        }
        return result;
      }
      _parseAsync(input) {
        const result = this._parse(input);
        return Promise.resolve(result);
      }
      parse(data, params) {
        const result = this.safeParse(data, params);
        if (result.success)
          return result.data;
        throw result.error;
      }
      safeParse(data, params) {
        const ctx = {
          common: {
            issues: [],
            async: params?.async ?? false,
            contextualErrorMap: params?.errorMap
          },
          path: params?.path || [],
          schemaErrorMap: this._def.errorMap,
          parent: null,
          data,
          parsedType: getParsedType(data)
        };
        const result = this._parseSync({ data, path: ctx.path, parent: ctx });
        return handleResult(ctx, result);
      }
      "~validate"(data) {
        const ctx = {
          common: {
            issues: [],
            async: !!this["~standard"].async
          },
          path: [],
          schemaErrorMap: this._def.errorMap,
          parent: null,
          data,
          parsedType: getParsedType(data)
        };
        if (!this["~standard"].async) {
          try {
            const result = this._parseSync({ data, path: [], parent: ctx });
            return isValid(result) ? {
              value: result.value
            } : {
              issues: ctx.common.issues
            };
          } catch (err) {
            if (err?.message?.toLowerCase()?.includes("encountered")) {
              this["~standard"].async = true;
            }
            ctx.common = {
              issues: [],
              async: true
            };
          }
        }
        return this._parseAsync({ data, path: [], parent: ctx }).then((result) => isValid(result) ? {
          value: result.value
        } : {
          issues: ctx.common.issues
        });
      }
      async parseAsync(data, params) {
        const result = await this.safeParseAsync(data, params);
        if (result.success)
          return result.data;
        throw result.error;
      }
      async safeParseAsync(data, params) {
        const ctx = {
          common: {
            issues: [],
            contextualErrorMap: params?.errorMap,
            async: true
          },
          path: params?.path || [],
          schemaErrorMap: this._def.errorMap,
          parent: null,
          data,
          parsedType: getParsedType(data)
        };
        const maybeAsyncResult = this._parse({ data, path: ctx.path, parent: ctx });
        const result = await (isAsync(maybeAsyncResult) ? maybeAsyncResult : Promise.resolve(maybeAsyncResult));
        return handleResult(ctx, result);
      }
      refine(check, message) {
        const getIssueProperties = (val) => {
          if (typeof message === "string" || typeof message === "undefined") {
            return { message };
          } else if (typeof message === "function") {
            return message(val);
          } else {
            return message;
          }
        };
        return this._refinement((val, ctx) => {
          const result = check(val);
          const setError = () => ctx.addIssue({
            code: ZodIssueCode.custom,
            ...getIssueProperties(val)
          });
          if (typeof Promise !== "undefined" && result instanceof Promise) {
            return result.then((data) => {
              if (!data) {
                setError();
                return false;
              } else {
                return true;
              }
            });
          }
          if (!result) {
            setError();
            return false;
          } else {
            return true;
          }
        });
      }
      refinement(check, refinementData) {
        return this._refinement((val, ctx) => {
          if (!check(val)) {
            ctx.addIssue(typeof refinementData === "function" ? refinementData(val, ctx) : refinementData);
            return false;
          } else {
            return true;
          }
        });
      }
      _refinement(refinement) {
        return new ZodEffects({
          schema: this,
          typeName: ZodFirstPartyTypeKind.ZodEffects,
          effect: { type: "refinement", refinement }
        });
      }
      superRefine(refinement) {
        return this._refinement(refinement);
      }
      constructor(def) {
        this.spa = this.safeParseAsync;
        this._def = def;
        this.parse = this.parse.bind(this);
        this.safeParse = this.safeParse.bind(this);
        this.parseAsync = this.parseAsync.bind(this);
        this.safeParseAsync = this.safeParseAsync.bind(this);
        this.spa = this.spa.bind(this);
        this.refine = this.refine.bind(this);
        this.refinement = this.refinement.bind(this);
        this.superRefine = this.superRefine.bind(this);
        this.optional = this.optional.bind(this);
        this.nullable = this.nullable.bind(this);
        this.nullish = this.nullish.bind(this);
        this.array = this.array.bind(this);
        this.promise = this.promise.bind(this);
        this.or = this.or.bind(this);
        this.and = this.and.bind(this);
        this.transform = this.transform.bind(this);
        this.brand = this.brand.bind(this);
        this.default = this.default.bind(this);
        this.catch = this.catch.bind(this);
        this.describe = this.describe.bind(this);
        this.pipe = this.pipe.bind(this);
        this.readonly = this.readonly.bind(this);
        this.isNullable = this.isNullable.bind(this);
        this.isOptional = this.isOptional.bind(this);
        this["~standard"] = {
          version: 1,
          vendor: "zod",
          validate: (data) => this["~validate"](data)
        };
      }
      optional() {
        return ZodOptional.create(this, this._def);
      }
      nullable() {
        return ZodNullable.create(this, this._def);
      }
      nullish() {
        return this.nullable().optional();
      }
      array() {
        return ZodArray.create(this);
      }
      promise() {
        return ZodPromise.create(this, this._def);
      }
      or(option) {
        return ZodUnion.create([this, option], this._def);
      }
      and(incoming) {
        return ZodIntersection.create(this, incoming, this._def);
      }
      transform(transform) {
        return new ZodEffects({
          ...processCreateParams(this._def),
          schema: this,
          typeName: ZodFirstPartyTypeKind.ZodEffects,
          effect: { type: "transform", transform }
        });
      }
      default(def) {
        const defaultValueFunc = typeof def === "function" ? def : () => def;
        return new ZodDefault({
          ...processCreateParams(this._def),
          innerType: this,
          defaultValue: defaultValueFunc,
          typeName: ZodFirstPartyTypeKind.ZodDefault
        });
      }
      brand() {
        return new ZodBranded({
          typeName: ZodFirstPartyTypeKind.ZodBranded,
          type: this,
          ...processCreateParams(this._def)
        });
      }
      catch(def) {
        const catchValueFunc = typeof def === "function" ? def : () => def;
        return new ZodCatch({
          ...processCreateParams(this._def),
          innerType: this,
          catchValue: catchValueFunc,
          typeName: ZodFirstPartyTypeKind.ZodCatch
        });
      }
      describe(description) {
        const This = this.constructor;
        return new This({
          ...this._def,
          description
        });
      }
      pipe(target) {
        return ZodPipeline.create(this, target);
      }
      readonly() {
        return ZodReadonly.create(this);
      }
      isOptional() {
        return this.safeParse(void 0).success;
      }
      isNullable() {
        return this.safeParse(null).success;
      }
    };
    cuidRegex = /^c[^\s-]{8,}$/i;
    cuid2Regex = /^[0-9a-z]+$/;
    ulidRegex = /^[0-9A-HJKMNP-TV-Z]{26}$/i;
    uuidRegex = /^[0-9a-fA-F]{8}\b-[0-9a-fA-F]{4}\b-[0-9a-fA-F]{4}\b-[0-9a-fA-F]{4}\b-[0-9a-fA-F]{12}$/i;
    nanoidRegex = /^[a-z0-9_-]{21}$/i;
    jwtRegex = /^[A-Za-z0-9-_]+\.[A-Za-z0-9-_]+\.[A-Za-z0-9-_]*$/;
    durationRegex = /^[-+]?P(?!$)(?:(?:[-+]?\d+Y)|(?:[-+]?\d+[.,]\d+Y$))?(?:(?:[-+]?\d+M)|(?:[-+]?\d+[.,]\d+M$))?(?:(?:[-+]?\d+W)|(?:[-+]?\d+[.,]\d+W$))?(?:(?:[-+]?\d+D)|(?:[-+]?\d+[.,]\d+D$))?(?:T(?=[\d+-])(?:(?:[-+]?\d+H)|(?:[-+]?\d+[.,]\d+H$))?(?:(?:[-+]?\d+M)|(?:[-+]?\d+[.,]\d+M$))?(?:[-+]?\d+(?:[.,]\d+)?S)?)??$/;
    emailRegex = /^(?!\.)(?!.*\.\.)([A-Z0-9_'+\-\.]*)[A-Z0-9_+-]@([A-Z0-9][A-Z0-9\-]*\.)+[A-Z]{2,}$/i;
    _emojiRegex = `^(\\p{Extended_Pictographic}|\\p{Emoji_Component})+$`;
    ipv4Regex = /^(?:(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])\.){3}(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])$/;
    ipv4CidrRegex = /^(?:(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])\.){3}(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])\/(3[0-2]|[12]?[0-9])$/;
    ipv6Regex = /^(([0-9a-fA-F]{1,4}:){7,7}[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,7}:|([0-9a-fA-F]{1,4}:){1,6}:[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,5}(:[0-9a-fA-F]{1,4}){1,2}|([0-9a-fA-F]{1,4}:){1,4}(:[0-9a-fA-F]{1,4}){1,3}|([0-9a-fA-F]{1,4}:){1,3}(:[0-9a-fA-F]{1,4}){1,4}|([0-9a-fA-F]{1,4}:){1,2}(:[0-9a-fA-F]{1,4}){1,5}|[0-9a-fA-F]{1,4}:((:[0-9a-fA-F]{1,4}){1,6})|:((:[0-9a-fA-F]{1,4}){1,7}|:)|fe80:(:[0-9a-fA-F]{0,4}){0,4}%[0-9a-zA-Z]{1,}|::(ffff(:0{1,4}){0,1}:){0,1}((25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])\.){3,3}(25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])|([0-9a-fA-F]{1,4}:){1,4}:((25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])\.){3,3}(25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9]))$/;
    ipv6CidrRegex = /^(([0-9a-fA-F]{1,4}:){7,7}[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,7}:|([0-9a-fA-F]{1,4}:){1,6}:[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,5}(:[0-9a-fA-F]{1,4}){1,2}|([0-9a-fA-F]{1,4}:){1,4}(:[0-9a-fA-F]{1,4}){1,3}|([0-9a-fA-F]{1,4}:){1,3}(:[0-9a-fA-F]{1,4}){1,4}|([0-9a-fA-F]{1,4}:){1,2}(:[0-9a-fA-F]{1,4}){1,5}|[0-9a-fA-F]{1,4}:((:[0-9a-fA-F]{1,4}){1,6})|:((:[0-9a-fA-F]{1,4}){1,7}|:)|fe80:(:[0-9a-fA-F]{0,4}){0,4}%[0-9a-zA-Z]{1,}|::(ffff(:0{1,4}){0,1}:){0,1}((25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])\.){3,3}(25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])|([0-9a-fA-F]{1,4}:){1,4}:((25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])\.){3,3}(25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9]))\/(12[0-8]|1[01][0-9]|[1-9]?[0-9])$/;
    base64Regex = /^([0-9a-zA-Z+/]{4})*(([0-9a-zA-Z+/]{2}==)|([0-9a-zA-Z+/]{3}=))?$/;
    base64urlRegex = /^([0-9a-zA-Z-_]{4})*(([0-9a-zA-Z-_]{2}(==)?)|([0-9a-zA-Z-_]{3}(=)?))?$/;
    dateRegexSource = `((\\d\\d[2468][048]|\\d\\d[13579][26]|\\d\\d0[48]|[02468][048]00|[13579][26]00)-02-29|\\d{4}-((0[13578]|1[02])-(0[1-9]|[12]\\d|3[01])|(0[469]|11)-(0[1-9]|[12]\\d|30)|(02)-(0[1-9]|1\\d|2[0-8])))`;
    dateRegex = new RegExp(`^${dateRegexSource}$`);
    ZodString = class _ZodString extends ZodType {
      _parse(input) {
        if (this._def.coerce) {
          input.data = String(input.data);
        }
        const parsedType = this._getType(input);
        if (parsedType !== ZodParsedType.string) {
          const ctx2 = this._getOrReturnCtx(input);
          addIssueToContext(ctx2, {
            code: ZodIssueCode.invalid_type,
            expected: ZodParsedType.string,
            received: ctx2.parsedType
          });
          return INVALID;
        }
        const status = new ParseStatus();
        let ctx = void 0;
        for (const check of this._def.checks) {
          if (check.kind === "min") {
            if (input.data.length < check.value) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                code: ZodIssueCode.too_small,
                minimum: check.value,
                type: "string",
                inclusive: true,
                exact: false,
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "max") {
            if (input.data.length > check.value) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                code: ZodIssueCode.too_big,
                maximum: check.value,
                type: "string",
                inclusive: true,
                exact: false,
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "length") {
            const tooBig = input.data.length > check.value;
            const tooSmall = input.data.length < check.value;
            if (tooBig || tooSmall) {
              ctx = this._getOrReturnCtx(input, ctx);
              if (tooBig) {
                addIssueToContext(ctx, {
                  code: ZodIssueCode.too_big,
                  maximum: check.value,
                  type: "string",
                  inclusive: true,
                  exact: true,
                  message: check.message
                });
              } else if (tooSmall) {
                addIssueToContext(ctx, {
                  code: ZodIssueCode.too_small,
                  minimum: check.value,
                  type: "string",
                  inclusive: true,
                  exact: true,
                  message: check.message
                });
              }
              status.dirty();
            }
          } else if (check.kind === "email") {
            if (!emailRegex.test(input.data)) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                validation: "email",
                code: ZodIssueCode.invalid_string,
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "emoji") {
            if (!emojiRegex) {
              emojiRegex = new RegExp(_emojiRegex, "u");
            }
            if (!emojiRegex.test(input.data)) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                validation: "emoji",
                code: ZodIssueCode.invalid_string,
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "uuid") {
            if (!uuidRegex.test(input.data)) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                validation: "uuid",
                code: ZodIssueCode.invalid_string,
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "nanoid") {
            if (!nanoidRegex.test(input.data)) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                validation: "nanoid",
                code: ZodIssueCode.invalid_string,
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "cuid") {
            if (!cuidRegex.test(input.data)) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                validation: "cuid",
                code: ZodIssueCode.invalid_string,
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "cuid2") {
            if (!cuid2Regex.test(input.data)) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                validation: "cuid2",
                code: ZodIssueCode.invalid_string,
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "ulid") {
            if (!ulidRegex.test(input.data)) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                validation: "ulid",
                code: ZodIssueCode.invalid_string,
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "url") {
            try {
              new URL(input.data);
            } catch {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                validation: "url",
                code: ZodIssueCode.invalid_string,
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "regex") {
            check.regex.lastIndex = 0;
            const testResult = check.regex.test(input.data);
            if (!testResult) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                validation: "regex",
                code: ZodIssueCode.invalid_string,
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "trim") {
            input.data = input.data.trim();
          } else if (check.kind === "includes") {
            if (!input.data.includes(check.value, check.position)) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                code: ZodIssueCode.invalid_string,
                validation: { includes: check.value, position: check.position },
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "toLowerCase") {
            input.data = input.data.toLowerCase();
          } else if (check.kind === "toUpperCase") {
            input.data = input.data.toUpperCase();
          } else if (check.kind === "startsWith") {
            if (!input.data.startsWith(check.value)) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                code: ZodIssueCode.invalid_string,
                validation: { startsWith: check.value },
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "endsWith") {
            if (!input.data.endsWith(check.value)) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                code: ZodIssueCode.invalid_string,
                validation: { endsWith: check.value },
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "datetime") {
            const regex = datetimeRegex(check);
            if (!regex.test(input.data)) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                code: ZodIssueCode.invalid_string,
                validation: "datetime",
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "date") {
            const regex = dateRegex;
            if (!regex.test(input.data)) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                code: ZodIssueCode.invalid_string,
                validation: "date",
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "time") {
            const regex = timeRegex(check);
            if (!regex.test(input.data)) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                code: ZodIssueCode.invalid_string,
                validation: "time",
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "duration") {
            if (!durationRegex.test(input.data)) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                validation: "duration",
                code: ZodIssueCode.invalid_string,
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "ip") {
            if (!isValidIP(input.data, check.version)) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                validation: "ip",
                code: ZodIssueCode.invalid_string,
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "jwt") {
            if (!isValidJWT(input.data, check.alg)) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                validation: "jwt",
                code: ZodIssueCode.invalid_string,
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "cidr") {
            if (!isValidCidr(input.data, check.version)) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                validation: "cidr",
                code: ZodIssueCode.invalid_string,
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "base64") {
            if (!base64Regex.test(input.data)) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                validation: "base64",
                code: ZodIssueCode.invalid_string,
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "base64url") {
            if (!base64urlRegex.test(input.data)) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                validation: "base64url",
                code: ZodIssueCode.invalid_string,
                message: check.message
              });
              status.dirty();
            }
          } else {
            util.assertNever(check);
          }
        }
        return { status: status.value, value: input.data };
      }
      _regex(regex, validation, message) {
        return this.refinement((data) => regex.test(data), {
          validation,
          code: ZodIssueCode.invalid_string,
          ...errorUtil.errToObj(message)
        });
      }
      _addCheck(check) {
        return new _ZodString({
          ...this._def,
          checks: [...this._def.checks, check]
        });
      }
      email(message) {
        return this._addCheck({ kind: "email", ...errorUtil.errToObj(message) });
      }
      url(message) {
        return this._addCheck({ kind: "url", ...errorUtil.errToObj(message) });
      }
      emoji(message) {
        return this._addCheck({ kind: "emoji", ...errorUtil.errToObj(message) });
      }
      uuid(message) {
        return this._addCheck({ kind: "uuid", ...errorUtil.errToObj(message) });
      }
      nanoid(message) {
        return this._addCheck({ kind: "nanoid", ...errorUtil.errToObj(message) });
      }
      cuid(message) {
        return this._addCheck({ kind: "cuid", ...errorUtil.errToObj(message) });
      }
      cuid2(message) {
        return this._addCheck({ kind: "cuid2", ...errorUtil.errToObj(message) });
      }
      ulid(message) {
        return this._addCheck({ kind: "ulid", ...errorUtil.errToObj(message) });
      }
      base64(message) {
        return this._addCheck({ kind: "base64", ...errorUtil.errToObj(message) });
      }
      base64url(message) {
        return this._addCheck({
          kind: "base64url",
          ...errorUtil.errToObj(message)
        });
      }
      jwt(options) {
        return this._addCheck({ kind: "jwt", ...errorUtil.errToObj(options) });
      }
      ip(options) {
        return this._addCheck({ kind: "ip", ...errorUtil.errToObj(options) });
      }
      cidr(options) {
        return this._addCheck({ kind: "cidr", ...errorUtil.errToObj(options) });
      }
      datetime(options) {
        if (typeof options === "string") {
          return this._addCheck({
            kind: "datetime",
            precision: null,
            offset: false,
            local: false,
            message: options
          });
        }
        return this._addCheck({
          kind: "datetime",
          precision: typeof options?.precision === "undefined" ? null : options?.precision,
          offset: options?.offset ?? false,
          local: options?.local ?? false,
          ...errorUtil.errToObj(options?.message)
        });
      }
      date(message) {
        return this._addCheck({ kind: "date", message });
      }
      time(options) {
        if (typeof options === "string") {
          return this._addCheck({
            kind: "time",
            precision: null,
            message: options
          });
        }
        return this._addCheck({
          kind: "time",
          precision: typeof options?.precision === "undefined" ? null : options?.precision,
          ...errorUtil.errToObj(options?.message)
        });
      }
      duration(message) {
        return this._addCheck({ kind: "duration", ...errorUtil.errToObj(message) });
      }
      regex(regex, message) {
        return this._addCheck({
          kind: "regex",
          regex,
          ...errorUtil.errToObj(message)
        });
      }
      includes(value, options) {
        return this._addCheck({
          kind: "includes",
          value,
          position: options?.position,
          ...errorUtil.errToObj(options?.message)
        });
      }
      startsWith(value, message) {
        return this._addCheck({
          kind: "startsWith",
          value,
          ...errorUtil.errToObj(message)
        });
      }
      endsWith(value, message) {
        return this._addCheck({
          kind: "endsWith",
          value,
          ...errorUtil.errToObj(message)
        });
      }
      min(minLength, message) {
        return this._addCheck({
          kind: "min",
          value: minLength,
          ...errorUtil.errToObj(message)
        });
      }
      max(maxLength, message) {
        return this._addCheck({
          kind: "max",
          value: maxLength,
          ...errorUtil.errToObj(message)
        });
      }
      length(len, message) {
        return this._addCheck({
          kind: "length",
          value: len,
          ...errorUtil.errToObj(message)
        });
      }
      /**
       * Equivalent to `.min(1)`
       */
      nonempty(message) {
        return this.min(1, errorUtil.errToObj(message));
      }
      trim() {
        return new _ZodString({
          ...this._def,
          checks: [...this._def.checks, { kind: "trim" }]
        });
      }
      toLowerCase() {
        return new _ZodString({
          ...this._def,
          checks: [...this._def.checks, { kind: "toLowerCase" }]
        });
      }
      toUpperCase() {
        return new _ZodString({
          ...this._def,
          checks: [...this._def.checks, { kind: "toUpperCase" }]
        });
      }
      get isDatetime() {
        return !!this._def.checks.find((ch) => ch.kind === "datetime");
      }
      get isDate() {
        return !!this._def.checks.find((ch) => ch.kind === "date");
      }
      get isTime() {
        return !!this._def.checks.find((ch) => ch.kind === "time");
      }
      get isDuration() {
        return !!this._def.checks.find((ch) => ch.kind === "duration");
      }
      get isEmail() {
        return !!this._def.checks.find((ch) => ch.kind === "email");
      }
      get isURL() {
        return !!this._def.checks.find((ch) => ch.kind === "url");
      }
      get isEmoji() {
        return !!this._def.checks.find((ch) => ch.kind === "emoji");
      }
      get isUUID() {
        return !!this._def.checks.find((ch) => ch.kind === "uuid");
      }
      get isNANOID() {
        return !!this._def.checks.find((ch) => ch.kind === "nanoid");
      }
      get isCUID() {
        return !!this._def.checks.find((ch) => ch.kind === "cuid");
      }
      get isCUID2() {
        return !!this._def.checks.find((ch) => ch.kind === "cuid2");
      }
      get isULID() {
        return !!this._def.checks.find((ch) => ch.kind === "ulid");
      }
      get isIP() {
        return !!this._def.checks.find((ch) => ch.kind === "ip");
      }
      get isCIDR() {
        return !!this._def.checks.find((ch) => ch.kind === "cidr");
      }
      get isBase64() {
        return !!this._def.checks.find((ch) => ch.kind === "base64");
      }
      get isBase64url() {
        return !!this._def.checks.find((ch) => ch.kind === "base64url");
      }
      get minLength() {
        let min = null;
        for (const ch of this._def.checks) {
          if (ch.kind === "min") {
            if (min === null || ch.value > min)
              min = ch.value;
          }
        }
        return min;
      }
      get maxLength() {
        let max = null;
        for (const ch of this._def.checks) {
          if (ch.kind === "max") {
            if (max === null || ch.value < max)
              max = ch.value;
          }
        }
        return max;
      }
    };
    ZodString.create = (params) => {
      return new ZodString({
        checks: [],
        typeName: ZodFirstPartyTypeKind.ZodString,
        coerce: params?.coerce ?? false,
        ...processCreateParams(params)
      });
    };
    ZodNumber = class _ZodNumber extends ZodType {
      constructor() {
        super(...arguments);
        this.min = this.gte;
        this.max = this.lte;
        this.step = this.multipleOf;
      }
      _parse(input) {
        if (this._def.coerce) {
          input.data = Number(input.data);
        }
        const parsedType = this._getType(input);
        if (parsedType !== ZodParsedType.number) {
          const ctx2 = this._getOrReturnCtx(input);
          addIssueToContext(ctx2, {
            code: ZodIssueCode.invalid_type,
            expected: ZodParsedType.number,
            received: ctx2.parsedType
          });
          return INVALID;
        }
        let ctx = void 0;
        const status = new ParseStatus();
        for (const check of this._def.checks) {
          if (check.kind === "int") {
            if (!util.isInteger(input.data)) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                code: ZodIssueCode.invalid_type,
                expected: "integer",
                received: "float",
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "min") {
            const tooSmall = check.inclusive ? input.data < check.value : input.data <= check.value;
            if (tooSmall) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                code: ZodIssueCode.too_small,
                minimum: check.value,
                type: "number",
                inclusive: check.inclusive,
                exact: false,
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "max") {
            const tooBig = check.inclusive ? input.data > check.value : input.data >= check.value;
            if (tooBig) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                code: ZodIssueCode.too_big,
                maximum: check.value,
                type: "number",
                inclusive: check.inclusive,
                exact: false,
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "multipleOf") {
            if (floatSafeRemainder(input.data, check.value) !== 0) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                code: ZodIssueCode.not_multiple_of,
                multipleOf: check.value,
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "finite") {
            if (!Number.isFinite(input.data)) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                code: ZodIssueCode.not_finite,
                message: check.message
              });
              status.dirty();
            }
          } else {
            util.assertNever(check);
          }
        }
        return { status: status.value, value: input.data };
      }
      gte(value, message) {
        return this.setLimit("min", value, true, errorUtil.toString(message));
      }
      gt(value, message) {
        return this.setLimit("min", value, false, errorUtil.toString(message));
      }
      lte(value, message) {
        return this.setLimit("max", value, true, errorUtil.toString(message));
      }
      lt(value, message) {
        return this.setLimit("max", value, false, errorUtil.toString(message));
      }
      setLimit(kind, value, inclusive, message) {
        return new _ZodNumber({
          ...this._def,
          checks: [
            ...this._def.checks,
            {
              kind,
              value,
              inclusive,
              message: errorUtil.toString(message)
            }
          ]
        });
      }
      _addCheck(check) {
        return new _ZodNumber({
          ...this._def,
          checks: [...this._def.checks, check]
        });
      }
      int(message) {
        return this._addCheck({
          kind: "int",
          message: errorUtil.toString(message)
        });
      }
      positive(message) {
        return this._addCheck({
          kind: "min",
          value: 0,
          inclusive: false,
          message: errorUtil.toString(message)
        });
      }
      negative(message) {
        return this._addCheck({
          kind: "max",
          value: 0,
          inclusive: false,
          message: errorUtil.toString(message)
        });
      }
      nonpositive(message) {
        return this._addCheck({
          kind: "max",
          value: 0,
          inclusive: true,
          message: errorUtil.toString(message)
        });
      }
      nonnegative(message) {
        return this._addCheck({
          kind: "min",
          value: 0,
          inclusive: true,
          message: errorUtil.toString(message)
        });
      }
      multipleOf(value, message) {
        return this._addCheck({
          kind: "multipleOf",
          value,
          message: errorUtil.toString(message)
        });
      }
      finite(message) {
        return this._addCheck({
          kind: "finite",
          message: errorUtil.toString(message)
        });
      }
      safe(message) {
        return this._addCheck({
          kind: "min",
          inclusive: true,
          value: Number.MIN_SAFE_INTEGER,
          message: errorUtil.toString(message)
        })._addCheck({
          kind: "max",
          inclusive: true,
          value: Number.MAX_SAFE_INTEGER,
          message: errorUtil.toString(message)
        });
      }
      get minValue() {
        let min = null;
        for (const ch of this._def.checks) {
          if (ch.kind === "min") {
            if (min === null || ch.value > min)
              min = ch.value;
          }
        }
        return min;
      }
      get maxValue() {
        let max = null;
        for (const ch of this._def.checks) {
          if (ch.kind === "max") {
            if (max === null || ch.value < max)
              max = ch.value;
          }
        }
        return max;
      }
      get isInt() {
        return !!this._def.checks.find((ch) => ch.kind === "int" || ch.kind === "multipleOf" && util.isInteger(ch.value));
      }
      get isFinite() {
        let max = null;
        let min = null;
        for (const ch of this._def.checks) {
          if (ch.kind === "finite" || ch.kind === "int" || ch.kind === "multipleOf") {
            return true;
          } else if (ch.kind === "min") {
            if (min === null || ch.value > min)
              min = ch.value;
          } else if (ch.kind === "max") {
            if (max === null || ch.value < max)
              max = ch.value;
          }
        }
        return Number.isFinite(min) && Number.isFinite(max);
      }
    };
    ZodNumber.create = (params) => {
      return new ZodNumber({
        checks: [],
        typeName: ZodFirstPartyTypeKind.ZodNumber,
        coerce: params?.coerce || false,
        ...processCreateParams(params)
      });
    };
    ZodBigInt = class _ZodBigInt extends ZodType {
      constructor() {
        super(...arguments);
        this.min = this.gte;
        this.max = this.lte;
      }
      _parse(input) {
        if (this._def.coerce) {
          try {
            input.data = BigInt(input.data);
          } catch {
            return this._getInvalidInput(input);
          }
        }
        const parsedType = this._getType(input);
        if (parsedType !== ZodParsedType.bigint) {
          return this._getInvalidInput(input);
        }
        let ctx = void 0;
        const status = new ParseStatus();
        for (const check of this._def.checks) {
          if (check.kind === "min") {
            const tooSmall = check.inclusive ? input.data < check.value : input.data <= check.value;
            if (tooSmall) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                code: ZodIssueCode.too_small,
                type: "bigint",
                minimum: check.value,
                inclusive: check.inclusive,
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "max") {
            const tooBig = check.inclusive ? input.data > check.value : input.data >= check.value;
            if (tooBig) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                code: ZodIssueCode.too_big,
                type: "bigint",
                maximum: check.value,
                inclusive: check.inclusive,
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "multipleOf") {
            if (input.data % check.value !== BigInt(0)) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                code: ZodIssueCode.not_multiple_of,
                multipleOf: check.value,
                message: check.message
              });
              status.dirty();
            }
          } else {
            util.assertNever(check);
          }
        }
        return { status: status.value, value: input.data };
      }
      _getInvalidInput(input) {
        const ctx = this._getOrReturnCtx(input);
        addIssueToContext(ctx, {
          code: ZodIssueCode.invalid_type,
          expected: ZodParsedType.bigint,
          received: ctx.parsedType
        });
        return INVALID;
      }
      gte(value, message) {
        return this.setLimit("min", value, true, errorUtil.toString(message));
      }
      gt(value, message) {
        return this.setLimit("min", value, false, errorUtil.toString(message));
      }
      lte(value, message) {
        return this.setLimit("max", value, true, errorUtil.toString(message));
      }
      lt(value, message) {
        return this.setLimit("max", value, false, errorUtil.toString(message));
      }
      setLimit(kind, value, inclusive, message) {
        return new _ZodBigInt({
          ...this._def,
          checks: [
            ...this._def.checks,
            {
              kind,
              value,
              inclusive,
              message: errorUtil.toString(message)
            }
          ]
        });
      }
      _addCheck(check) {
        return new _ZodBigInt({
          ...this._def,
          checks: [...this._def.checks, check]
        });
      }
      positive(message) {
        return this._addCheck({
          kind: "min",
          value: BigInt(0),
          inclusive: false,
          message: errorUtil.toString(message)
        });
      }
      negative(message) {
        return this._addCheck({
          kind: "max",
          value: BigInt(0),
          inclusive: false,
          message: errorUtil.toString(message)
        });
      }
      nonpositive(message) {
        return this._addCheck({
          kind: "max",
          value: BigInt(0),
          inclusive: true,
          message: errorUtil.toString(message)
        });
      }
      nonnegative(message) {
        return this._addCheck({
          kind: "min",
          value: BigInt(0),
          inclusive: true,
          message: errorUtil.toString(message)
        });
      }
      multipleOf(value, message) {
        return this._addCheck({
          kind: "multipleOf",
          value,
          message: errorUtil.toString(message)
        });
      }
      get minValue() {
        let min = null;
        for (const ch of this._def.checks) {
          if (ch.kind === "min") {
            if (min === null || ch.value > min)
              min = ch.value;
          }
        }
        return min;
      }
      get maxValue() {
        let max = null;
        for (const ch of this._def.checks) {
          if (ch.kind === "max") {
            if (max === null || ch.value < max)
              max = ch.value;
          }
        }
        return max;
      }
    };
    ZodBigInt.create = (params) => {
      return new ZodBigInt({
        checks: [],
        typeName: ZodFirstPartyTypeKind.ZodBigInt,
        coerce: params?.coerce ?? false,
        ...processCreateParams(params)
      });
    };
    ZodBoolean = class extends ZodType {
      _parse(input) {
        if (this._def.coerce) {
          input.data = Boolean(input.data);
        }
        const parsedType = this._getType(input);
        if (parsedType !== ZodParsedType.boolean) {
          const ctx = this._getOrReturnCtx(input);
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_type,
            expected: ZodParsedType.boolean,
            received: ctx.parsedType
          });
          return INVALID;
        }
        return OK(input.data);
      }
    };
    ZodBoolean.create = (params) => {
      return new ZodBoolean({
        typeName: ZodFirstPartyTypeKind.ZodBoolean,
        coerce: params?.coerce || false,
        ...processCreateParams(params)
      });
    };
    ZodDate = class _ZodDate extends ZodType {
      _parse(input) {
        if (this._def.coerce) {
          input.data = new Date(input.data);
        }
        const parsedType = this._getType(input);
        if (parsedType !== ZodParsedType.date) {
          const ctx2 = this._getOrReturnCtx(input);
          addIssueToContext(ctx2, {
            code: ZodIssueCode.invalid_type,
            expected: ZodParsedType.date,
            received: ctx2.parsedType
          });
          return INVALID;
        }
        if (Number.isNaN(input.data.getTime())) {
          const ctx2 = this._getOrReturnCtx(input);
          addIssueToContext(ctx2, {
            code: ZodIssueCode.invalid_date
          });
          return INVALID;
        }
        const status = new ParseStatus();
        let ctx = void 0;
        for (const check of this._def.checks) {
          if (check.kind === "min") {
            if (input.data.getTime() < check.value) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                code: ZodIssueCode.too_small,
                message: check.message,
                inclusive: true,
                exact: false,
                minimum: check.value,
                type: "date"
              });
              status.dirty();
            }
          } else if (check.kind === "max") {
            if (input.data.getTime() > check.value) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                code: ZodIssueCode.too_big,
                message: check.message,
                inclusive: true,
                exact: false,
                maximum: check.value,
                type: "date"
              });
              status.dirty();
            }
          } else {
            util.assertNever(check);
          }
        }
        return {
          status: status.value,
          value: new Date(input.data.getTime())
        };
      }
      _addCheck(check) {
        return new _ZodDate({
          ...this._def,
          checks: [...this._def.checks, check]
        });
      }
      min(minDate, message) {
        return this._addCheck({
          kind: "min",
          value: minDate.getTime(),
          message: errorUtil.toString(message)
        });
      }
      max(maxDate, message) {
        return this._addCheck({
          kind: "max",
          value: maxDate.getTime(),
          message: errorUtil.toString(message)
        });
      }
      get minDate() {
        let min = null;
        for (const ch of this._def.checks) {
          if (ch.kind === "min") {
            if (min === null || ch.value > min)
              min = ch.value;
          }
        }
        return min != null ? new Date(min) : null;
      }
      get maxDate() {
        let max = null;
        for (const ch of this._def.checks) {
          if (ch.kind === "max") {
            if (max === null || ch.value < max)
              max = ch.value;
          }
        }
        return max != null ? new Date(max) : null;
      }
    };
    ZodDate.create = (params) => {
      return new ZodDate({
        checks: [],
        coerce: params?.coerce || false,
        typeName: ZodFirstPartyTypeKind.ZodDate,
        ...processCreateParams(params)
      });
    };
    ZodSymbol = class extends ZodType {
      _parse(input) {
        const parsedType = this._getType(input);
        if (parsedType !== ZodParsedType.symbol) {
          const ctx = this._getOrReturnCtx(input);
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_type,
            expected: ZodParsedType.symbol,
            received: ctx.parsedType
          });
          return INVALID;
        }
        return OK(input.data);
      }
    };
    ZodSymbol.create = (params) => {
      return new ZodSymbol({
        typeName: ZodFirstPartyTypeKind.ZodSymbol,
        ...processCreateParams(params)
      });
    };
    ZodUndefined = class extends ZodType {
      _parse(input) {
        const parsedType = this._getType(input);
        if (parsedType !== ZodParsedType.undefined) {
          const ctx = this._getOrReturnCtx(input);
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_type,
            expected: ZodParsedType.undefined,
            received: ctx.parsedType
          });
          return INVALID;
        }
        return OK(input.data);
      }
    };
    ZodUndefined.create = (params) => {
      return new ZodUndefined({
        typeName: ZodFirstPartyTypeKind.ZodUndefined,
        ...processCreateParams(params)
      });
    };
    ZodNull = class extends ZodType {
      _parse(input) {
        const parsedType = this._getType(input);
        if (parsedType !== ZodParsedType.null) {
          const ctx = this._getOrReturnCtx(input);
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_type,
            expected: ZodParsedType.null,
            received: ctx.parsedType
          });
          return INVALID;
        }
        return OK(input.data);
      }
    };
    ZodNull.create = (params) => {
      return new ZodNull({
        typeName: ZodFirstPartyTypeKind.ZodNull,
        ...processCreateParams(params)
      });
    };
    ZodAny = class extends ZodType {
      constructor() {
        super(...arguments);
        this._any = true;
      }
      _parse(input) {
        return OK(input.data);
      }
    };
    ZodAny.create = (params) => {
      return new ZodAny({
        typeName: ZodFirstPartyTypeKind.ZodAny,
        ...processCreateParams(params)
      });
    };
    ZodUnknown = class extends ZodType {
      constructor() {
        super(...arguments);
        this._unknown = true;
      }
      _parse(input) {
        return OK(input.data);
      }
    };
    ZodUnknown.create = (params) => {
      return new ZodUnknown({
        typeName: ZodFirstPartyTypeKind.ZodUnknown,
        ...processCreateParams(params)
      });
    };
    ZodNever = class extends ZodType {
      _parse(input) {
        const ctx = this._getOrReturnCtx(input);
        addIssueToContext(ctx, {
          code: ZodIssueCode.invalid_type,
          expected: ZodParsedType.never,
          received: ctx.parsedType
        });
        return INVALID;
      }
    };
    ZodNever.create = (params) => {
      return new ZodNever({
        typeName: ZodFirstPartyTypeKind.ZodNever,
        ...processCreateParams(params)
      });
    };
    ZodVoid = class extends ZodType {
      _parse(input) {
        const parsedType = this._getType(input);
        if (parsedType !== ZodParsedType.undefined) {
          const ctx = this._getOrReturnCtx(input);
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_type,
            expected: ZodParsedType.void,
            received: ctx.parsedType
          });
          return INVALID;
        }
        return OK(input.data);
      }
    };
    ZodVoid.create = (params) => {
      return new ZodVoid({
        typeName: ZodFirstPartyTypeKind.ZodVoid,
        ...processCreateParams(params)
      });
    };
    ZodArray = class _ZodArray extends ZodType {
      _parse(input) {
        const { ctx, status } = this._processInputParams(input);
        const def = this._def;
        if (ctx.parsedType !== ZodParsedType.array) {
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_type,
            expected: ZodParsedType.array,
            received: ctx.parsedType
          });
          return INVALID;
        }
        if (def.exactLength !== null) {
          const tooBig = ctx.data.length > def.exactLength.value;
          const tooSmall = ctx.data.length < def.exactLength.value;
          if (tooBig || tooSmall) {
            addIssueToContext(ctx, {
              code: tooBig ? ZodIssueCode.too_big : ZodIssueCode.too_small,
              minimum: tooSmall ? def.exactLength.value : void 0,
              maximum: tooBig ? def.exactLength.value : void 0,
              type: "array",
              inclusive: true,
              exact: true,
              message: def.exactLength.message
            });
            status.dirty();
          }
        }
        if (def.minLength !== null) {
          if (ctx.data.length < def.minLength.value) {
            addIssueToContext(ctx, {
              code: ZodIssueCode.too_small,
              minimum: def.minLength.value,
              type: "array",
              inclusive: true,
              exact: false,
              message: def.minLength.message
            });
            status.dirty();
          }
        }
        if (def.maxLength !== null) {
          if (ctx.data.length > def.maxLength.value) {
            addIssueToContext(ctx, {
              code: ZodIssueCode.too_big,
              maximum: def.maxLength.value,
              type: "array",
              inclusive: true,
              exact: false,
              message: def.maxLength.message
            });
            status.dirty();
          }
        }
        if (ctx.common.async) {
          return Promise.all([...ctx.data].map((item, i) => {
            return def.type._parseAsync(new ParseInputLazyPath(ctx, item, ctx.path, i));
          })).then((result2) => {
            return ParseStatus.mergeArray(status, result2);
          });
        }
        const result = [...ctx.data].map((item, i) => {
          return def.type._parseSync(new ParseInputLazyPath(ctx, item, ctx.path, i));
        });
        return ParseStatus.mergeArray(status, result);
      }
      get element() {
        return this._def.type;
      }
      min(minLength, message) {
        return new _ZodArray({
          ...this._def,
          minLength: { value: minLength, message: errorUtil.toString(message) }
        });
      }
      max(maxLength, message) {
        return new _ZodArray({
          ...this._def,
          maxLength: { value: maxLength, message: errorUtil.toString(message) }
        });
      }
      length(len, message) {
        return new _ZodArray({
          ...this._def,
          exactLength: { value: len, message: errorUtil.toString(message) }
        });
      }
      nonempty(message) {
        return this.min(1, message);
      }
    };
    ZodArray.create = (schema, params) => {
      return new ZodArray({
        type: schema,
        minLength: null,
        maxLength: null,
        exactLength: null,
        typeName: ZodFirstPartyTypeKind.ZodArray,
        ...processCreateParams(params)
      });
    };
    ZodObject = class _ZodObject extends ZodType {
      constructor() {
        super(...arguments);
        this._cached = null;
        this.nonstrict = this.passthrough;
        this.augment = this.extend;
      }
      _getCached() {
        if (this._cached !== null)
          return this._cached;
        const shape = this._def.shape();
        const keys = util.objectKeys(shape);
        this._cached = { shape, keys };
        return this._cached;
      }
      _parse(input) {
        const parsedType = this._getType(input);
        if (parsedType !== ZodParsedType.object) {
          const ctx2 = this._getOrReturnCtx(input);
          addIssueToContext(ctx2, {
            code: ZodIssueCode.invalid_type,
            expected: ZodParsedType.object,
            received: ctx2.parsedType
          });
          return INVALID;
        }
        const { status, ctx } = this._processInputParams(input);
        const { shape, keys: shapeKeys } = this._getCached();
        const extraKeys = [];
        if (!(this._def.catchall instanceof ZodNever && this._def.unknownKeys === "strip")) {
          for (const key in ctx.data) {
            if (!shapeKeys.includes(key)) {
              extraKeys.push(key);
            }
          }
        }
        const pairs = [];
        for (const key of shapeKeys) {
          const keyValidator = shape[key];
          const value = ctx.data[key];
          pairs.push({
            key: { status: "valid", value: key },
            value: keyValidator._parse(new ParseInputLazyPath(ctx, value, ctx.path, key)),
            alwaysSet: key in ctx.data
          });
        }
        if (this._def.catchall instanceof ZodNever) {
          const unknownKeys = this._def.unknownKeys;
          if (unknownKeys === "passthrough") {
            for (const key of extraKeys) {
              pairs.push({
                key: { status: "valid", value: key },
                value: { status: "valid", value: ctx.data[key] }
              });
            }
          } else if (unknownKeys === "strict") {
            if (extraKeys.length > 0) {
              addIssueToContext(ctx, {
                code: ZodIssueCode.unrecognized_keys,
                keys: extraKeys
              });
              status.dirty();
            }
          } else if (unknownKeys === "strip") {
          } else {
            throw new Error(`Internal ZodObject error: invalid unknownKeys value.`);
          }
        } else {
          const catchall = this._def.catchall;
          for (const key of extraKeys) {
            const value = ctx.data[key];
            pairs.push({
              key: { status: "valid", value: key },
              value: catchall._parse(
                new ParseInputLazyPath(ctx, value, ctx.path, key)
                //, ctx.child(key), value, getParsedType(value)
              ),
              alwaysSet: key in ctx.data
            });
          }
        }
        if (ctx.common.async) {
          return Promise.resolve().then(async () => {
            const syncPairs = [];
            for (const pair of pairs) {
              const key = await pair.key;
              const value = await pair.value;
              syncPairs.push({
                key,
                value,
                alwaysSet: pair.alwaysSet
              });
            }
            return syncPairs;
          }).then((syncPairs) => {
            return ParseStatus.mergeObjectSync(status, syncPairs);
          });
        } else {
          return ParseStatus.mergeObjectSync(status, pairs);
        }
      }
      get shape() {
        return this._def.shape();
      }
      strict(message) {
        errorUtil.errToObj;
        return new _ZodObject({
          ...this._def,
          unknownKeys: "strict",
          ...message !== void 0 ? {
            errorMap: (issue, ctx) => {
              const defaultError = this._def.errorMap?.(issue, ctx).message ?? ctx.defaultError;
              if (issue.code === "unrecognized_keys")
                return {
                  message: errorUtil.errToObj(message).message ?? defaultError
                };
              return {
                message: defaultError
              };
            }
          } : {}
        });
      }
      strip() {
        return new _ZodObject({
          ...this._def,
          unknownKeys: "strip"
        });
      }
      passthrough() {
        return new _ZodObject({
          ...this._def,
          unknownKeys: "passthrough"
        });
      }
      // const AugmentFactory =
      //   <Def extends ZodObjectDef>(def: Def) =>
      //   <Augmentation extends ZodRawShape>(
      //     augmentation: Augmentation
      //   ): ZodObject<
      //     extendShape<ReturnType<Def["shape"]>, Augmentation>,
      //     Def["unknownKeys"],
      //     Def["catchall"]
      //   > => {
      //     return new ZodObject({
      //       ...def,
      //       shape: () => ({
      //         ...def.shape(),
      //         ...augmentation,
      //       }),
      //     }) as any;
      //   };
      extend(augmentation) {
        return new _ZodObject({
          ...this._def,
          shape: () => ({
            ...this._def.shape(),
            ...augmentation
          })
        });
      }
      /**
       * Prior to zod@1.0.12 there was a bug in the
       * inferred type of merged objects. Please
       * upgrade if you are experiencing issues.
       */
      merge(merging) {
        const merged = new _ZodObject({
          unknownKeys: merging._def.unknownKeys,
          catchall: merging._def.catchall,
          shape: () => ({
            ...this._def.shape(),
            ...merging._def.shape()
          }),
          typeName: ZodFirstPartyTypeKind.ZodObject
        });
        return merged;
      }
      // merge<
      //   Incoming extends AnyZodObject,
      //   Augmentation extends Incoming["shape"],
      //   NewOutput extends {
      //     [k in keyof Augmentation | keyof Output]: k extends keyof Augmentation
      //       ? Augmentation[k]["_output"]
      //       : k extends keyof Output
      //       ? Output[k]
      //       : never;
      //   },
      //   NewInput extends {
      //     [k in keyof Augmentation | keyof Input]: k extends keyof Augmentation
      //       ? Augmentation[k]["_input"]
      //       : k extends keyof Input
      //       ? Input[k]
      //       : never;
      //   }
      // >(
      //   merging: Incoming
      // ): ZodObject<
      //   extendShape<T, ReturnType<Incoming["_def"]["shape"]>>,
      //   Incoming["_def"]["unknownKeys"],
      //   Incoming["_def"]["catchall"],
      //   NewOutput,
      //   NewInput
      // > {
      //   const merged: any = new ZodObject({
      //     unknownKeys: merging._def.unknownKeys,
      //     catchall: merging._def.catchall,
      //     shape: () =>
      //       objectUtil.mergeShapes(this._def.shape(), merging._def.shape()),
      //     typeName: ZodFirstPartyTypeKind.ZodObject,
      //   }) as any;
      //   return merged;
      // }
      setKey(key, schema) {
        return this.augment({ [key]: schema });
      }
      // merge<Incoming extends AnyZodObject>(
      //   merging: Incoming
      // ): //ZodObject<T & Incoming["_shape"], UnknownKeys, Catchall> = (merging) => {
      // ZodObject<
      //   extendShape<T, ReturnType<Incoming["_def"]["shape"]>>,
      //   Incoming["_def"]["unknownKeys"],
      //   Incoming["_def"]["catchall"]
      // > {
      //   // const mergedShape = objectUtil.mergeShapes(
      //   //   this._def.shape(),
      //   //   merging._def.shape()
      //   // );
      //   const merged: any = new ZodObject({
      //     unknownKeys: merging._def.unknownKeys,
      //     catchall: merging._def.catchall,
      //     shape: () =>
      //       objectUtil.mergeShapes(this._def.shape(), merging._def.shape()),
      //     typeName: ZodFirstPartyTypeKind.ZodObject,
      //   }) as any;
      //   return merged;
      // }
      catchall(index) {
        return new _ZodObject({
          ...this._def,
          catchall: index
        });
      }
      pick(mask) {
        const shape = {};
        for (const key of util.objectKeys(mask)) {
          if (mask[key] && this.shape[key]) {
            shape[key] = this.shape[key];
          }
        }
        return new _ZodObject({
          ...this._def,
          shape: () => shape
        });
      }
      omit(mask) {
        const shape = {};
        for (const key of util.objectKeys(this.shape)) {
          if (!mask[key]) {
            shape[key] = this.shape[key];
          }
        }
        return new _ZodObject({
          ...this._def,
          shape: () => shape
        });
      }
      /**
       * @deprecated
       */
      deepPartial() {
        return deepPartialify(this);
      }
      partial(mask) {
        const newShape = {};
        for (const key of util.objectKeys(this.shape)) {
          const fieldSchema = this.shape[key];
          if (mask && !mask[key]) {
            newShape[key] = fieldSchema;
          } else {
            newShape[key] = fieldSchema.optional();
          }
        }
        return new _ZodObject({
          ...this._def,
          shape: () => newShape
        });
      }
      required(mask) {
        const newShape = {};
        for (const key of util.objectKeys(this.shape)) {
          if (mask && !mask[key]) {
            newShape[key] = this.shape[key];
          } else {
            const fieldSchema = this.shape[key];
            let newField = fieldSchema;
            while (newField instanceof ZodOptional) {
              newField = newField._def.innerType;
            }
            newShape[key] = newField;
          }
        }
        return new _ZodObject({
          ...this._def,
          shape: () => newShape
        });
      }
      keyof() {
        return createZodEnum(util.objectKeys(this.shape));
      }
    };
    ZodObject.create = (shape, params) => {
      return new ZodObject({
        shape: () => shape,
        unknownKeys: "strip",
        catchall: ZodNever.create(),
        typeName: ZodFirstPartyTypeKind.ZodObject,
        ...processCreateParams(params)
      });
    };
    ZodObject.strictCreate = (shape, params) => {
      return new ZodObject({
        shape: () => shape,
        unknownKeys: "strict",
        catchall: ZodNever.create(),
        typeName: ZodFirstPartyTypeKind.ZodObject,
        ...processCreateParams(params)
      });
    };
    ZodObject.lazycreate = (shape, params) => {
      return new ZodObject({
        shape,
        unknownKeys: "strip",
        catchall: ZodNever.create(),
        typeName: ZodFirstPartyTypeKind.ZodObject,
        ...processCreateParams(params)
      });
    };
    ZodUnion = class extends ZodType {
      _parse(input) {
        const { ctx } = this._processInputParams(input);
        const options = this._def.options;
        function handleResults(results) {
          for (const result of results) {
            if (result.result.status === "valid") {
              return result.result;
            }
          }
          for (const result of results) {
            if (result.result.status === "dirty") {
              ctx.common.issues.push(...result.ctx.common.issues);
              return result.result;
            }
          }
          const unionErrors = results.map((result) => new ZodError(result.ctx.common.issues));
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_union,
            unionErrors
          });
          return INVALID;
        }
        if (ctx.common.async) {
          return Promise.all(options.map(async (option) => {
            const childCtx = {
              ...ctx,
              common: {
                ...ctx.common,
                issues: []
              },
              parent: null
            };
            return {
              result: await option._parseAsync({
                data: ctx.data,
                path: ctx.path,
                parent: childCtx
              }),
              ctx: childCtx
            };
          })).then(handleResults);
        } else {
          let dirty = void 0;
          const issues = [];
          for (const option of options) {
            const childCtx = {
              ...ctx,
              common: {
                ...ctx.common,
                issues: []
              },
              parent: null
            };
            const result = option._parseSync({
              data: ctx.data,
              path: ctx.path,
              parent: childCtx
            });
            if (result.status === "valid") {
              return result;
            } else if (result.status === "dirty" && !dirty) {
              dirty = { result, ctx: childCtx };
            }
            if (childCtx.common.issues.length) {
              issues.push(childCtx.common.issues);
            }
          }
          if (dirty) {
            ctx.common.issues.push(...dirty.ctx.common.issues);
            return dirty.result;
          }
          const unionErrors = issues.map((issues2) => new ZodError(issues2));
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_union,
            unionErrors
          });
          return INVALID;
        }
      }
      get options() {
        return this._def.options;
      }
    };
    ZodUnion.create = (types, params) => {
      return new ZodUnion({
        options: types,
        typeName: ZodFirstPartyTypeKind.ZodUnion,
        ...processCreateParams(params)
      });
    };
    getDiscriminator = (type) => {
      if (type instanceof ZodLazy) {
        return getDiscriminator(type.schema);
      } else if (type instanceof ZodEffects) {
        return getDiscriminator(type.innerType());
      } else if (type instanceof ZodLiteral) {
        return [type.value];
      } else if (type instanceof ZodEnum) {
        return type.options;
      } else if (type instanceof ZodNativeEnum) {
        return util.objectValues(type.enum);
      } else if (type instanceof ZodDefault) {
        return getDiscriminator(type._def.innerType);
      } else if (type instanceof ZodUndefined) {
        return [void 0];
      } else if (type instanceof ZodNull) {
        return [null];
      } else if (type instanceof ZodOptional) {
        return [void 0, ...getDiscriminator(type.unwrap())];
      } else if (type instanceof ZodNullable) {
        return [null, ...getDiscriminator(type.unwrap())];
      } else if (type instanceof ZodBranded) {
        return getDiscriminator(type.unwrap());
      } else if (type instanceof ZodReadonly) {
        return getDiscriminator(type.unwrap());
      } else if (type instanceof ZodCatch) {
        return getDiscriminator(type._def.innerType);
      } else {
        return [];
      }
    };
    ZodDiscriminatedUnion = class _ZodDiscriminatedUnion extends ZodType {
      _parse(input) {
        const { ctx } = this._processInputParams(input);
        if (ctx.parsedType !== ZodParsedType.object) {
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_type,
            expected: ZodParsedType.object,
            received: ctx.parsedType
          });
          return INVALID;
        }
        const discriminator = this.discriminator;
        const discriminatorValue = ctx.data[discriminator];
        const option = this.optionsMap.get(discriminatorValue);
        if (!option) {
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_union_discriminator,
            options: Array.from(this.optionsMap.keys()),
            path: [discriminator]
          });
          return INVALID;
        }
        if (ctx.common.async) {
          return option._parseAsync({
            data: ctx.data,
            path: ctx.path,
            parent: ctx
          });
        } else {
          return option._parseSync({
            data: ctx.data,
            path: ctx.path,
            parent: ctx
          });
        }
      }
      get discriminator() {
        return this._def.discriminator;
      }
      get options() {
        return this._def.options;
      }
      get optionsMap() {
        return this._def.optionsMap;
      }
      /**
       * The constructor of the discriminated union schema. Its behaviour is very similar to that of the normal z.union() constructor.
       * However, it only allows a union of objects, all of which need to share a discriminator property. This property must
       * have a different value for each object in the union.
       * @param discriminator the name of the discriminator property
       * @param types an array of object schemas
       * @param params
       */
      static create(discriminator, options, params) {
        const optionsMap = /* @__PURE__ */ new Map();
        for (const type of options) {
          const discriminatorValues = getDiscriminator(type.shape[discriminator]);
          if (!discriminatorValues.length) {
            throw new Error(`A discriminator value for key \`${discriminator}\` could not be extracted from all schema options`);
          }
          for (const value of discriminatorValues) {
            if (optionsMap.has(value)) {
              throw new Error(`Discriminator property ${String(discriminator)} has duplicate value ${String(value)}`);
            }
            optionsMap.set(value, type);
          }
        }
        return new _ZodDiscriminatedUnion({
          typeName: ZodFirstPartyTypeKind.ZodDiscriminatedUnion,
          discriminator,
          options,
          optionsMap,
          ...processCreateParams(params)
        });
      }
    };
    ZodIntersection = class extends ZodType {
      _parse(input) {
        const { status, ctx } = this._processInputParams(input);
        const handleParsed = (parsedLeft, parsedRight) => {
          if (isAborted(parsedLeft) || isAborted(parsedRight)) {
            return INVALID;
          }
          const merged = mergeValues(parsedLeft.value, parsedRight.value);
          if (!merged.valid) {
            addIssueToContext(ctx, {
              code: ZodIssueCode.invalid_intersection_types
            });
            return INVALID;
          }
          if (isDirty(parsedLeft) || isDirty(parsedRight)) {
            status.dirty();
          }
          return { status: status.value, value: merged.data };
        };
        if (ctx.common.async) {
          return Promise.all([
            this._def.left._parseAsync({
              data: ctx.data,
              path: ctx.path,
              parent: ctx
            }),
            this._def.right._parseAsync({
              data: ctx.data,
              path: ctx.path,
              parent: ctx
            })
          ]).then(([left, right]) => handleParsed(left, right));
        } else {
          return handleParsed(this._def.left._parseSync({
            data: ctx.data,
            path: ctx.path,
            parent: ctx
          }), this._def.right._parseSync({
            data: ctx.data,
            path: ctx.path,
            parent: ctx
          }));
        }
      }
    };
    ZodIntersection.create = (left, right, params) => {
      return new ZodIntersection({
        left,
        right,
        typeName: ZodFirstPartyTypeKind.ZodIntersection,
        ...processCreateParams(params)
      });
    };
    ZodTuple = class _ZodTuple extends ZodType {
      _parse(input) {
        const { status, ctx } = this._processInputParams(input);
        if (ctx.parsedType !== ZodParsedType.array) {
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_type,
            expected: ZodParsedType.array,
            received: ctx.parsedType
          });
          return INVALID;
        }
        if (ctx.data.length < this._def.items.length) {
          addIssueToContext(ctx, {
            code: ZodIssueCode.too_small,
            minimum: this._def.items.length,
            inclusive: true,
            exact: false,
            type: "array"
          });
          return INVALID;
        }
        const rest = this._def.rest;
        if (!rest && ctx.data.length > this._def.items.length) {
          addIssueToContext(ctx, {
            code: ZodIssueCode.too_big,
            maximum: this._def.items.length,
            inclusive: true,
            exact: false,
            type: "array"
          });
          status.dirty();
        }
        const items = [...ctx.data].map((item, itemIndex) => {
          const schema = this._def.items[itemIndex] || this._def.rest;
          if (!schema)
            return null;
          return schema._parse(new ParseInputLazyPath(ctx, item, ctx.path, itemIndex));
        }).filter((x) => !!x);
        if (ctx.common.async) {
          return Promise.all(items).then((results) => {
            return ParseStatus.mergeArray(status, results);
          });
        } else {
          return ParseStatus.mergeArray(status, items);
        }
      }
      get items() {
        return this._def.items;
      }
      rest(rest) {
        return new _ZodTuple({
          ...this._def,
          rest
        });
      }
    };
    ZodTuple.create = (schemas, params) => {
      if (!Array.isArray(schemas)) {
        throw new Error("You must pass an array of schemas to z.tuple([ ... ])");
      }
      return new ZodTuple({
        items: schemas,
        typeName: ZodFirstPartyTypeKind.ZodTuple,
        rest: null,
        ...processCreateParams(params)
      });
    };
    ZodRecord = class _ZodRecord extends ZodType {
      get keySchema() {
        return this._def.keyType;
      }
      get valueSchema() {
        return this._def.valueType;
      }
      _parse(input) {
        const { status, ctx } = this._processInputParams(input);
        if (ctx.parsedType !== ZodParsedType.object) {
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_type,
            expected: ZodParsedType.object,
            received: ctx.parsedType
          });
          return INVALID;
        }
        const pairs = [];
        const keyType = this._def.keyType;
        const valueType = this._def.valueType;
        for (const key in ctx.data) {
          pairs.push({
            key: keyType._parse(new ParseInputLazyPath(ctx, key, ctx.path, key)),
            value: valueType._parse(new ParseInputLazyPath(ctx, ctx.data[key], ctx.path, key)),
            alwaysSet: key in ctx.data
          });
        }
        if (ctx.common.async) {
          return ParseStatus.mergeObjectAsync(status, pairs);
        } else {
          return ParseStatus.mergeObjectSync(status, pairs);
        }
      }
      get element() {
        return this._def.valueType;
      }
      static create(first, second, third) {
        if (second instanceof ZodType) {
          return new _ZodRecord({
            keyType: first,
            valueType: second,
            typeName: ZodFirstPartyTypeKind.ZodRecord,
            ...processCreateParams(third)
          });
        }
        return new _ZodRecord({
          keyType: ZodString.create(),
          valueType: first,
          typeName: ZodFirstPartyTypeKind.ZodRecord,
          ...processCreateParams(second)
        });
      }
    };
    ZodMap = class extends ZodType {
      get keySchema() {
        return this._def.keyType;
      }
      get valueSchema() {
        return this._def.valueType;
      }
      _parse(input) {
        const { status, ctx } = this._processInputParams(input);
        if (ctx.parsedType !== ZodParsedType.map) {
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_type,
            expected: ZodParsedType.map,
            received: ctx.parsedType
          });
          return INVALID;
        }
        const keyType = this._def.keyType;
        const valueType = this._def.valueType;
        const pairs = [...ctx.data.entries()].map(([key, value], index) => {
          return {
            key: keyType._parse(new ParseInputLazyPath(ctx, key, ctx.path, [index, "key"])),
            value: valueType._parse(new ParseInputLazyPath(ctx, value, ctx.path, [index, "value"]))
          };
        });
        if (ctx.common.async) {
          const finalMap = /* @__PURE__ */ new Map();
          return Promise.resolve().then(async () => {
            for (const pair of pairs) {
              const key = await pair.key;
              const value = await pair.value;
              if (key.status === "aborted" || value.status === "aborted") {
                return INVALID;
              }
              if (key.status === "dirty" || value.status === "dirty") {
                status.dirty();
              }
              finalMap.set(key.value, value.value);
            }
            return { status: status.value, value: finalMap };
          });
        } else {
          const finalMap = /* @__PURE__ */ new Map();
          for (const pair of pairs) {
            const key = pair.key;
            const value = pair.value;
            if (key.status === "aborted" || value.status === "aborted") {
              return INVALID;
            }
            if (key.status === "dirty" || value.status === "dirty") {
              status.dirty();
            }
            finalMap.set(key.value, value.value);
          }
          return { status: status.value, value: finalMap };
        }
      }
    };
    ZodMap.create = (keyType, valueType, params) => {
      return new ZodMap({
        valueType,
        keyType,
        typeName: ZodFirstPartyTypeKind.ZodMap,
        ...processCreateParams(params)
      });
    };
    ZodSet = class _ZodSet extends ZodType {
      _parse(input) {
        const { status, ctx } = this._processInputParams(input);
        if (ctx.parsedType !== ZodParsedType.set) {
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_type,
            expected: ZodParsedType.set,
            received: ctx.parsedType
          });
          return INVALID;
        }
        const def = this._def;
        if (def.minSize !== null) {
          if (ctx.data.size < def.minSize.value) {
            addIssueToContext(ctx, {
              code: ZodIssueCode.too_small,
              minimum: def.minSize.value,
              type: "set",
              inclusive: true,
              exact: false,
              message: def.minSize.message
            });
            status.dirty();
          }
        }
        if (def.maxSize !== null) {
          if (ctx.data.size > def.maxSize.value) {
            addIssueToContext(ctx, {
              code: ZodIssueCode.too_big,
              maximum: def.maxSize.value,
              type: "set",
              inclusive: true,
              exact: false,
              message: def.maxSize.message
            });
            status.dirty();
          }
        }
        const valueType = this._def.valueType;
        function finalizeSet(elements2) {
          const parsedSet = /* @__PURE__ */ new Set();
          for (const element of elements2) {
            if (element.status === "aborted")
              return INVALID;
            if (element.status === "dirty")
              status.dirty();
            parsedSet.add(element.value);
          }
          return { status: status.value, value: parsedSet };
        }
        const elements = [...ctx.data.values()].map((item, i) => valueType._parse(new ParseInputLazyPath(ctx, item, ctx.path, i)));
        if (ctx.common.async) {
          return Promise.all(elements).then((elements2) => finalizeSet(elements2));
        } else {
          return finalizeSet(elements);
        }
      }
      min(minSize, message) {
        return new _ZodSet({
          ...this._def,
          minSize: { value: minSize, message: errorUtil.toString(message) }
        });
      }
      max(maxSize, message) {
        return new _ZodSet({
          ...this._def,
          maxSize: { value: maxSize, message: errorUtil.toString(message) }
        });
      }
      size(size, message) {
        return this.min(size, message).max(size, message);
      }
      nonempty(message) {
        return this.min(1, message);
      }
    };
    ZodSet.create = (valueType, params) => {
      return new ZodSet({
        valueType,
        minSize: null,
        maxSize: null,
        typeName: ZodFirstPartyTypeKind.ZodSet,
        ...processCreateParams(params)
      });
    };
    ZodFunction = class _ZodFunction extends ZodType {
      constructor() {
        super(...arguments);
        this.validate = this.implement;
      }
      _parse(input) {
        const { ctx } = this._processInputParams(input);
        if (ctx.parsedType !== ZodParsedType.function) {
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_type,
            expected: ZodParsedType.function,
            received: ctx.parsedType
          });
          return INVALID;
        }
        function makeArgsIssue(args, error) {
          return makeIssue({
            data: args,
            path: ctx.path,
            errorMaps: [ctx.common.contextualErrorMap, ctx.schemaErrorMap, getErrorMap(), en_default].filter((x) => !!x),
            issueData: {
              code: ZodIssueCode.invalid_arguments,
              argumentsError: error
            }
          });
        }
        function makeReturnsIssue(returns, error) {
          return makeIssue({
            data: returns,
            path: ctx.path,
            errorMaps: [ctx.common.contextualErrorMap, ctx.schemaErrorMap, getErrorMap(), en_default].filter((x) => !!x),
            issueData: {
              code: ZodIssueCode.invalid_return_type,
              returnTypeError: error
            }
          });
        }
        const params = { errorMap: ctx.common.contextualErrorMap };
        const fn = ctx.data;
        if (this._def.returns instanceof ZodPromise) {
          const me = this;
          return OK(async function(...args) {
            const error = new ZodError([]);
            const parsedArgs = await me._def.args.parseAsync(args, params).catch((e) => {
              error.addIssue(makeArgsIssue(args, e));
              throw error;
            });
            const result = await Reflect.apply(fn, this, parsedArgs);
            const parsedReturns = await me._def.returns._def.type.parseAsync(result, params).catch((e) => {
              error.addIssue(makeReturnsIssue(result, e));
              throw error;
            });
            return parsedReturns;
          });
        } else {
          const me = this;
          return OK(function(...args) {
            const parsedArgs = me._def.args.safeParse(args, params);
            if (!parsedArgs.success) {
              throw new ZodError([makeArgsIssue(args, parsedArgs.error)]);
            }
            const result = Reflect.apply(fn, this, parsedArgs.data);
            const parsedReturns = me._def.returns.safeParse(result, params);
            if (!parsedReturns.success) {
              throw new ZodError([makeReturnsIssue(result, parsedReturns.error)]);
            }
            return parsedReturns.data;
          });
        }
      }
      parameters() {
        return this._def.args;
      }
      returnType() {
        return this._def.returns;
      }
      args(...items) {
        return new _ZodFunction({
          ...this._def,
          args: ZodTuple.create(items).rest(ZodUnknown.create())
        });
      }
      returns(returnType) {
        return new _ZodFunction({
          ...this._def,
          returns: returnType
        });
      }
      implement(func) {
        const validatedFunc = this.parse(func);
        return validatedFunc;
      }
      strictImplement(func) {
        const validatedFunc = this.parse(func);
        return validatedFunc;
      }
      static create(args, returns, params) {
        return new _ZodFunction({
          args: args ? args : ZodTuple.create([]).rest(ZodUnknown.create()),
          returns: returns || ZodUnknown.create(),
          typeName: ZodFirstPartyTypeKind.ZodFunction,
          ...processCreateParams(params)
        });
      }
    };
    ZodLazy = class extends ZodType {
      get schema() {
        return this._def.getter();
      }
      _parse(input) {
        const { ctx } = this._processInputParams(input);
        const lazySchema = this._def.getter();
        return lazySchema._parse({ data: ctx.data, path: ctx.path, parent: ctx });
      }
    };
    ZodLazy.create = (getter, params) => {
      return new ZodLazy({
        getter,
        typeName: ZodFirstPartyTypeKind.ZodLazy,
        ...processCreateParams(params)
      });
    };
    ZodLiteral = class extends ZodType {
      _parse(input) {
        if (input.data !== this._def.value) {
          const ctx = this._getOrReturnCtx(input);
          addIssueToContext(ctx, {
            received: ctx.data,
            code: ZodIssueCode.invalid_literal,
            expected: this._def.value
          });
          return INVALID;
        }
        return { status: "valid", value: input.data };
      }
      get value() {
        return this._def.value;
      }
    };
    ZodLiteral.create = (value, params) => {
      return new ZodLiteral({
        value,
        typeName: ZodFirstPartyTypeKind.ZodLiteral,
        ...processCreateParams(params)
      });
    };
    ZodEnum = class _ZodEnum extends ZodType {
      _parse(input) {
        if (typeof input.data !== "string") {
          const ctx = this._getOrReturnCtx(input);
          const expectedValues = this._def.values;
          addIssueToContext(ctx, {
            expected: util.joinValues(expectedValues),
            received: ctx.parsedType,
            code: ZodIssueCode.invalid_type
          });
          return INVALID;
        }
        if (!this._cache) {
          this._cache = new Set(this._def.values);
        }
        if (!this._cache.has(input.data)) {
          const ctx = this._getOrReturnCtx(input);
          const expectedValues = this._def.values;
          addIssueToContext(ctx, {
            received: ctx.data,
            code: ZodIssueCode.invalid_enum_value,
            options: expectedValues
          });
          return INVALID;
        }
        return OK(input.data);
      }
      get options() {
        return this._def.values;
      }
      get enum() {
        const enumValues = {};
        for (const val of this._def.values) {
          enumValues[val] = val;
        }
        return enumValues;
      }
      get Values() {
        const enumValues = {};
        for (const val of this._def.values) {
          enumValues[val] = val;
        }
        return enumValues;
      }
      get Enum() {
        const enumValues = {};
        for (const val of this._def.values) {
          enumValues[val] = val;
        }
        return enumValues;
      }
      extract(values, newDef = this._def) {
        return _ZodEnum.create(values, {
          ...this._def,
          ...newDef
        });
      }
      exclude(values, newDef = this._def) {
        return _ZodEnum.create(this.options.filter((opt) => !values.includes(opt)), {
          ...this._def,
          ...newDef
        });
      }
    };
    ZodEnum.create = createZodEnum;
    ZodNativeEnum = class extends ZodType {
      _parse(input) {
        const nativeEnumValues = util.getValidEnumValues(this._def.values);
        const ctx = this._getOrReturnCtx(input);
        if (ctx.parsedType !== ZodParsedType.string && ctx.parsedType !== ZodParsedType.number) {
          const expectedValues = util.objectValues(nativeEnumValues);
          addIssueToContext(ctx, {
            expected: util.joinValues(expectedValues),
            received: ctx.parsedType,
            code: ZodIssueCode.invalid_type
          });
          return INVALID;
        }
        if (!this._cache) {
          this._cache = new Set(util.getValidEnumValues(this._def.values));
        }
        if (!this._cache.has(input.data)) {
          const expectedValues = util.objectValues(nativeEnumValues);
          addIssueToContext(ctx, {
            received: ctx.data,
            code: ZodIssueCode.invalid_enum_value,
            options: expectedValues
          });
          return INVALID;
        }
        return OK(input.data);
      }
      get enum() {
        return this._def.values;
      }
    };
    ZodNativeEnum.create = (values, params) => {
      return new ZodNativeEnum({
        values,
        typeName: ZodFirstPartyTypeKind.ZodNativeEnum,
        ...processCreateParams(params)
      });
    };
    ZodPromise = class extends ZodType {
      unwrap() {
        return this._def.type;
      }
      _parse(input) {
        const { ctx } = this._processInputParams(input);
        if (ctx.parsedType !== ZodParsedType.promise && ctx.common.async === false) {
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_type,
            expected: ZodParsedType.promise,
            received: ctx.parsedType
          });
          return INVALID;
        }
        const promisified = ctx.parsedType === ZodParsedType.promise ? ctx.data : Promise.resolve(ctx.data);
        return OK(promisified.then((data) => {
          return this._def.type.parseAsync(data, {
            path: ctx.path,
            errorMap: ctx.common.contextualErrorMap
          });
        }));
      }
    };
    ZodPromise.create = (schema, params) => {
      return new ZodPromise({
        type: schema,
        typeName: ZodFirstPartyTypeKind.ZodPromise,
        ...processCreateParams(params)
      });
    };
    ZodEffects = class extends ZodType {
      innerType() {
        return this._def.schema;
      }
      sourceType() {
        return this._def.schema._def.typeName === ZodFirstPartyTypeKind.ZodEffects ? this._def.schema.sourceType() : this._def.schema;
      }
      _parse(input) {
        const { status, ctx } = this._processInputParams(input);
        const effect = this._def.effect || null;
        const checkCtx = {
          addIssue: (arg) => {
            addIssueToContext(ctx, arg);
            if (arg.fatal) {
              status.abort();
            } else {
              status.dirty();
            }
          },
          get path() {
            return ctx.path;
          }
        };
        checkCtx.addIssue = checkCtx.addIssue.bind(checkCtx);
        if (effect.type === "preprocess") {
          const processed = effect.transform(ctx.data, checkCtx);
          if (ctx.common.async) {
            return Promise.resolve(processed).then(async (processed2) => {
              if (status.value === "aborted")
                return INVALID;
              const result = await this._def.schema._parseAsync({
                data: processed2,
                path: ctx.path,
                parent: ctx
              });
              if (result.status === "aborted")
                return INVALID;
              if (result.status === "dirty")
                return DIRTY(result.value);
              if (status.value === "dirty")
                return DIRTY(result.value);
              return result;
            });
          } else {
            if (status.value === "aborted")
              return INVALID;
            const result = this._def.schema._parseSync({
              data: processed,
              path: ctx.path,
              parent: ctx
            });
            if (result.status === "aborted")
              return INVALID;
            if (result.status === "dirty")
              return DIRTY(result.value);
            if (status.value === "dirty")
              return DIRTY(result.value);
            return result;
          }
        }
        if (effect.type === "refinement") {
          const executeRefinement = (acc) => {
            const result = effect.refinement(acc, checkCtx);
            if (ctx.common.async) {
              return Promise.resolve(result);
            }
            if (result instanceof Promise) {
              throw new Error("Async refinement encountered during synchronous parse operation. Use .parseAsync instead.");
            }
            return acc;
          };
          if (ctx.common.async === false) {
            const inner = this._def.schema._parseSync({
              data: ctx.data,
              path: ctx.path,
              parent: ctx
            });
            if (inner.status === "aborted")
              return INVALID;
            if (inner.status === "dirty")
              status.dirty();
            executeRefinement(inner.value);
            return { status: status.value, value: inner.value };
          } else {
            return this._def.schema._parseAsync({ data: ctx.data, path: ctx.path, parent: ctx }).then((inner) => {
              if (inner.status === "aborted")
                return INVALID;
              if (inner.status === "dirty")
                status.dirty();
              return executeRefinement(inner.value).then(() => {
                return { status: status.value, value: inner.value };
              });
            });
          }
        }
        if (effect.type === "transform") {
          if (ctx.common.async === false) {
            const base = this._def.schema._parseSync({
              data: ctx.data,
              path: ctx.path,
              parent: ctx
            });
            if (!isValid(base))
              return INVALID;
            const result = effect.transform(base.value, checkCtx);
            if (result instanceof Promise) {
              throw new Error(`Asynchronous transform encountered during synchronous parse operation. Use .parseAsync instead.`);
            }
            return { status: status.value, value: result };
          } else {
            return this._def.schema._parseAsync({ data: ctx.data, path: ctx.path, parent: ctx }).then((base) => {
              if (!isValid(base))
                return INVALID;
              return Promise.resolve(effect.transform(base.value, checkCtx)).then((result) => ({
                status: status.value,
                value: result
              }));
            });
          }
        }
        util.assertNever(effect);
      }
    };
    ZodEffects.create = (schema, effect, params) => {
      return new ZodEffects({
        schema,
        typeName: ZodFirstPartyTypeKind.ZodEffects,
        effect,
        ...processCreateParams(params)
      });
    };
    ZodEffects.createWithPreprocess = (preprocess, schema, params) => {
      return new ZodEffects({
        schema,
        effect: { type: "preprocess", transform: preprocess },
        typeName: ZodFirstPartyTypeKind.ZodEffects,
        ...processCreateParams(params)
      });
    };
    ZodOptional = class extends ZodType {
      _parse(input) {
        const parsedType = this._getType(input);
        if (parsedType === ZodParsedType.undefined) {
          return OK(void 0);
        }
        return this._def.innerType._parse(input);
      }
      unwrap() {
        return this._def.innerType;
      }
    };
    ZodOptional.create = (type, params) => {
      return new ZodOptional({
        innerType: type,
        typeName: ZodFirstPartyTypeKind.ZodOptional,
        ...processCreateParams(params)
      });
    };
    ZodNullable = class extends ZodType {
      _parse(input) {
        const parsedType = this._getType(input);
        if (parsedType === ZodParsedType.null) {
          return OK(null);
        }
        return this._def.innerType._parse(input);
      }
      unwrap() {
        return this._def.innerType;
      }
    };
    ZodNullable.create = (type, params) => {
      return new ZodNullable({
        innerType: type,
        typeName: ZodFirstPartyTypeKind.ZodNullable,
        ...processCreateParams(params)
      });
    };
    ZodDefault = class extends ZodType {
      _parse(input) {
        const { ctx } = this._processInputParams(input);
        let data = ctx.data;
        if (ctx.parsedType === ZodParsedType.undefined) {
          data = this._def.defaultValue();
        }
        return this._def.innerType._parse({
          data,
          path: ctx.path,
          parent: ctx
        });
      }
      removeDefault() {
        return this._def.innerType;
      }
    };
    ZodDefault.create = (type, params) => {
      return new ZodDefault({
        innerType: type,
        typeName: ZodFirstPartyTypeKind.ZodDefault,
        defaultValue: typeof params.default === "function" ? params.default : () => params.default,
        ...processCreateParams(params)
      });
    };
    ZodCatch = class extends ZodType {
      _parse(input) {
        const { ctx } = this._processInputParams(input);
        const newCtx = {
          ...ctx,
          common: {
            ...ctx.common,
            issues: []
          }
        };
        const result = this._def.innerType._parse({
          data: newCtx.data,
          path: newCtx.path,
          parent: {
            ...newCtx
          }
        });
        if (isAsync(result)) {
          return result.then((result2) => {
            return {
              status: "valid",
              value: result2.status === "valid" ? result2.value : this._def.catchValue({
                get error() {
                  return new ZodError(newCtx.common.issues);
                },
                input: newCtx.data
              })
            };
          });
        } else {
          return {
            status: "valid",
            value: result.status === "valid" ? result.value : this._def.catchValue({
              get error() {
                return new ZodError(newCtx.common.issues);
              },
              input: newCtx.data
            })
          };
        }
      }
      removeCatch() {
        return this._def.innerType;
      }
    };
    ZodCatch.create = (type, params) => {
      return new ZodCatch({
        innerType: type,
        typeName: ZodFirstPartyTypeKind.ZodCatch,
        catchValue: typeof params.catch === "function" ? params.catch : () => params.catch,
        ...processCreateParams(params)
      });
    };
    ZodNaN = class extends ZodType {
      _parse(input) {
        const parsedType = this._getType(input);
        if (parsedType !== ZodParsedType.nan) {
          const ctx = this._getOrReturnCtx(input);
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_type,
            expected: ZodParsedType.nan,
            received: ctx.parsedType
          });
          return INVALID;
        }
        return { status: "valid", value: input.data };
      }
    };
    ZodNaN.create = (params) => {
      return new ZodNaN({
        typeName: ZodFirstPartyTypeKind.ZodNaN,
        ...processCreateParams(params)
      });
    };
    BRAND = /* @__PURE__ */ Symbol("zod_brand");
    ZodBranded = class extends ZodType {
      _parse(input) {
        const { ctx } = this._processInputParams(input);
        const data = ctx.data;
        return this._def.type._parse({
          data,
          path: ctx.path,
          parent: ctx
        });
      }
      unwrap() {
        return this._def.type;
      }
    };
    ZodPipeline = class _ZodPipeline extends ZodType {
      _parse(input) {
        const { status, ctx } = this._processInputParams(input);
        if (ctx.common.async) {
          const handleAsync = async () => {
            const inResult = await this._def.in._parseAsync({
              data: ctx.data,
              path: ctx.path,
              parent: ctx
            });
            if (inResult.status === "aborted")
              return INVALID;
            if (inResult.status === "dirty") {
              status.dirty();
              return DIRTY(inResult.value);
            } else {
              return this._def.out._parseAsync({
                data: inResult.value,
                path: ctx.path,
                parent: ctx
              });
            }
          };
          return handleAsync();
        } else {
          const inResult = this._def.in._parseSync({
            data: ctx.data,
            path: ctx.path,
            parent: ctx
          });
          if (inResult.status === "aborted")
            return INVALID;
          if (inResult.status === "dirty") {
            status.dirty();
            return {
              status: "dirty",
              value: inResult.value
            };
          } else {
            return this._def.out._parseSync({
              data: inResult.value,
              path: ctx.path,
              parent: ctx
            });
          }
        }
      }
      static create(a, b) {
        return new _ZodPipeline({
          in: a,
          out: b,
          typeName: ZodFirstPartyTypeKind.ZodPipeline
        });
      }
    };
    ZodReadonly = class extends ZodType {
      _parse(input) {
        const result = this._def.innerType._parse(input);
        const freeze = (data) => {
          if (isValid(data)) {
            data.value = Object.freeze(data.value);
          }
          return data;
        };
        return isAsync(result) ? result.then((data) => freeze(data)) : freeze(result);
      }
      unwrap() {
        return this._def.innerType;
      }
    };
    ZodReadonly.create = (type, params) => {
      return new ZodReadonly({
        innerType: type,
        typeName: ZodFirstPartyTypeKind.ZodReadonly,
        ...processCreateParams(params)
      });
    };
    late = {
      object: ZodObject.lazycreate
    };
    (function(ZodFirstPartyTypeKind2) {
      ZodFirstPartyTypeKind2["ZodString"] = "ZodString";
      ZodFirstPartyTypeKind2["ZodNumber"] = "ZodNumber";
      ZodFirstPartyTypeKind2["ZodNaN"] = "ZodNaN";
      ZodFirstPartyTypeKind2["ZodBigInt"] = "ZodBigInt";
      ZodFirstPartyTypeKind2["ZodBoolean"] = "ZodBoolean";
      ZodFirstPartyTypeKind2["ZodDate"] = "ZodDate";
      ZodFirstPartyTypeKind2["ZodSymbol"] = "ZodSymbol";
      ZodFirstPartyTypeKind2["ZodUndefined"] = "ZodUndefined";
      ZodFirstPartyTypeKind2["ZodNull"] = "ZodNull";
      ZodFirstPartyTypeKind2["ZodAny"] = "ZodAny";
      ZodFirstPartyTypeKind2["ZodUnknown"] = "ZodUnknown";
      ZodFirstPartyTypeKind2["ZodNever"] = "ZodNever";
      ZodFirstPartyTypeKind2["ZodVoid"] = "ZodVoid";
      ZodFirstPartyTypeKind2["ZodArray"] = "ZodArray";
      ZodFirstPartyTypeKind2["ZodObject"] = "ZodObject";
      ZodFirstPartyTypeKind2["ZodUnion"] = "ZodUnion";
      ZodFirstPartyTypeKind2["ZodDiscriminatedUnion"] = "ZodDiscriminatedUnion";
      ZodFirstPartyTypeKind2["ZodIntersection"] = "ZodIntersection";
      ZodFirstPartyTypeKind2["ZodTuple"] = "ZodTuple";
      ZodFirstPartyTypeKind2["ZodRecord"] = "ZodRecord";
      ZodFirstPartyTypeKind2["ZodMap"] = "ZodMap";
      ZodFirstPartyTypeKind2["ZodSet"] = "ZodSet";
      ZodFirstPartyTypeKind2["ZodFunction"] = "ZodFunction";
      ZodFirstPartyTypeKind2["ZodLazy"] = "ZodLazy";
      ZodFirstPartyTypeKind2["ZodLiteral"] = "ZodLiteral";
      ZodFirstPartyTypeKind2["ZodEnum"] = "ZodEnum";
      ZodFirstPartyTypeKind2["ZodEffects"] = "ZodEffects";
      ZodFirstPartyTypeKind2["ZodNativeEnum"] = "ZodNativeEnum";
      ZodFirstPartyTypeKind2["ZodOptional"] = "ZodOptional";
      ZodFirstPartyTypeKind2["ZodNullable"] = "ZodNullable";
      ZodFirstPartyTypeKind2["ZodDefault"] = "ZodDefault";
      ZodFirstPartyTypeKind2["ZodCatch"] = "ZodCatch";
      ZodFirstPartyTypeKind2["ZodPromise"] = "ZodPromise";
      ZodFirstPartyTypeKind2["ZodBranded"] = "ZodBranded";
      ZodFirstPartyTypeKind2["ZodPipeline"] = "ZodPipeline";
      ZodFirstPartyTypeKind2["ZodReadonly"] = "ZodReadonly";
    })(ZodFirstPartyTypeKind || (ZodFirstPartyTypeKind = {}));
    instanceOfType = (cls, params = {
      message: `Input not instance of ${cls.name}`
    }) => custom((data) => data instanceof cls, params);
    stringType = ZodString.create;
    numberType = ZodNumber.create;
    nanType = ZodNaN.create;
    bigIntType = ZodBigInt.create;
    booleanType = ZodBoolean.create;
    dateType = ZodDate.create;
    symbolType = ZodSymbol.create;
    undefinedType = ZodUndefined.create;
    nullType = ZodNull.create;
    anyType = ZodAny.create;
    unknownType = ZodUnknown.create;
    neverType = ZodNever.create;
    voidType = ZodVoid.create;
    arrayType = ZodArray.create;
    objectType = ZodObject.create;
    strictObjectType = ZodObject.strictCreate;
    unionType = ZodUnion.create;
    discriminatedUnionType = ZodDiscriminatedUnion.create;
    intersectionType = ZodIntersection.create;
    tupleType = ZodTuple.create;
    recordType = ZodRecord.create;
    mapType = ZodMap.create;
    setType = ZodSet.create;
    functionType = ZodFunction.create;
    lazyType = ZodLazy.create;
    literalType = ZodLiteral.create;
    enumType = ZodEnum.create;
    nativeEnumType = ZodNativeEnum.create;
    promiseType = ZodPromise.create;
    effectsType = ZodEffects.create;
    optionalType = ZodOptional.create;
    nullableType = ZodNullable.create;
    preprocessType = ZodEffects.createWithPreprocess;
    pipelineType = ZodPipeline.create;
    ostring = () => stringType().optional();
    onumber = () => numberType().optional();
    oboolean = () => booleanType().optional();
    coerce = {
      string: ((arg) => ZodString.create({ ...arg, coerce: true })),
      number: ((arg) => ZodNumber.create({ ...arg, coerce: true })),
      boolean: ((arg) => ZodBoolean.create({
        ...arg,
        coerce: true
      })),
      bigint: ((arg) => ZodBigInt.create({ ...arg, coerce: true })),
      date: ((arg) => ZodDate.create({ ...arg, coerce: true }))
    };
    NEVER = INVALID;
  }
});

// node_modules/zod/v3/external.js
var external_exports = {};
__export(external_exports, {
  BRAND: () => BRAND,
  DIRTY: () => DIRTY,
  EMPTY_PATH: () => EMPTY_PATH,
  INVALID: () => INVALID,
  NEVER: () => NEVER,
  OK: () => OK,
  ParseStatus: () => ParseStatus,
  Schema: () => ZodType,
  ZodAny: () => ZodAny,
  ZodArray: () => ZodArray,
  ZodBigInt: () => ZodBigInt,
  ZodBoolean: () => ZodBoolean,
  ZodBranded: () => ZodBranded,
  ZodCatch: () => ZodCatch,
  ZodDate: () => ZodDate,
  ZodDefault: () => ZodDefault,
  ZodDiscriminatedUnion: () => ZodDiscriminatedUnion,
  ZodEffects: () => ZodEffects,
  ZodEnum: () => ZodEnum,
  ZodError: () => ZodError,
  ZodFirstPartyTypeKind: () => ZodFirstPartyTypeKind,
  ZodFunction: () => ZodFunction,
  ZodIntersection: () => ZodIntersection,
  ZodIssueCode: () => ZodIssueCode,
  ZodLazy: () => ZodLazy,
  ZodLiteral: () => ZodLiteral,
  ZodMap: () => ZodMap,
  ZodNaN: () => ZodNaN,
  ZodNativeEnum: () => ZodNativeEnum,
  ZodNever: () => ZodNever,
  ZodNull: () => ZodNull,
  ZodNullable: () => ZodNullable,
  ZodNumber: () => ZodNumber,
  ZodObject: () => ZodObject,
  ZodOptional: () => ZodOptional,
  ZodParsedType: () => ZodParsedType,
  ZodPipeline: () => ZodPipeline,
  ZodPromise: () => ZodPromise,
  ZodReadonly: () => ZodReadonly,
  ZodRecord: () => ZodRecord,
  ZodSchema: () => ZodType,
  ZodSet: () => ZodSet,
  ZodString: () => ZodString,
  ZodSymbol: () => ZodSymbol,
  ZodTransformer: () => ZodEffects,
  ZodTuple: () => ZodTuple,
  ZodType: () => ZodType,
  ZodUndefined: () => ZodUndefined,
  ZodUnion: () => ZodUnion,
  ZodUnknown: () => ZodUnknown,
  ZodVoid: () => ZodVoid,
  addIssueToContext: () => addIssueToContext,
  any: () => anyType,
  array: () => arrayType,
  bigint: () => bigIntType,
  boolean: () => booleanType,
  coerce: () => coerce,
  custom: () => custom,
  date: () => dateType,
  datetimeRegex: () => datetimeRegex,
  defaultErrorMap: () => en_default,
  discriminatedUnion: () => discriminatedUnionType,
  effect: () => effectsType,
  enum: () => enumType,
  function: () => functionType,
  getErrorMap: () => getErrorMap,
  getParsedType: () => getParsedType,
  instanceof: () => instanceOfType,
  intersection: () => intersectionType,
  isAborted: () => isAborted,
  isAsync: () => isAsync,
  isDirty: () => isDirty,
  isValid: () => isValid,
  late: () => late,
  lazy: () => lazyType,
  literal: () => literalType,
  makeIssue: () => makeIssue,
  map: () => mapType,
  nan: () => nanType,
  nativeEnum: () => nativeEnumType,
  never: () => neverType,
  null: () => nullType,
  nullable: () => nullableType,
  number: () => numberType,
  object: () => objectType,
  objectUtil: () => objectUtil,
  oboolean: () => oboolean,
  onumber: () => onumber,
  optional: () => optionalType,
  ostring: () => ostring,
  pipeline: () => pipelineType,
  preprocess: () => preprocessType,
  promise: () => promiseType,
  quotelessJson: () => quotelessJson,
  record: () => recordType,
  set: () => setType,
  setErrorMap: () => setErrorMap,
  strictObject: () => strictObjectType,
  string: () => stringType,
  symbol: () => symbolType,
  transformer: () => effectsType,
  tuple: () => tupleType,
  undefined: () => undefinedType,
  union: () => unionType,
  unknown: () => unknownType,
  util: () => util,
  void: () => voidType
});
var init_external = __esm({
  "node_modules/zod/v3/external.js"() {
    init_errors();
    init_parseUtil();
    init_typeAliases();
    init_util();
    init_types();
    init_ZodError();
  }
});

// node_modules/zod/index.js
var init_zod = __esm({
  "node_modules/zod/index.js"() {
    init_external();
    init_external();
  }
});

// src/lib/atomic-write.ts
function ensureDirSync(dir) {
  if (fsSync.existsSync(dir)) {
    return;
  }
  try {
    fsSync.mkdirSync(dir, { recursive: true });
  } catch (err) {
    if (err.code === "EEXIST") {
      return;
    }
    throw err;
  }
}
function shouldRetryRename(error) {
  if (process.platform !== "win32") {
    return false;
  }
  const err = error;
  return err?.code === "EPERM" || err?.code === "EBUSY" || err?.code === "EACCES";
}
function renameSyncWithRetry(tempPath, filePath, renameImpl, maxAttempts = 10, delayMs = 3) {
  let lastError = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      renameImpl(tempPath, filePath);
      return;
    } catch (error) {
      if (!shouldRetryRename(error)) {
        throw error;
      }
      lastError = error;
      if (attempt < maxAttempts - 1) {
        try {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
        } catch {
        }
      }
    }
  }
  if (lastError) {
    throw lastError;
  }
}
function writeAllSync(fd, content, label, position = null) {
  const bytes = typeof content === "string" ? Buffer.from(content, "utf-8") : Buffer.from(content);
  let offset = 0;
  while (offset < bytes.length) {
    const written = fsSync.writeSync(
      fd,
      bytes,
      offset,
      bytes.length - offset,
      position === null ? null : position + offset
    );
    if (!Number.isInteger(written) || written <= 0) {
      throw new Error(`${label} made no progress`);
    }
    offset += written;
  }
  if (fsSync.fstatSync(fd).size !== bytes.length) {
    throw new Error(`${label} size verification failed`);
  }
}
function privateModeEnforced(fd) {
  if (process.platform === "win32") return true;
  const before = Number(fsSync.fstatSync(fd).mode) & 511;
  if (before === 384) return true;
  try {
    fsSync.fchmodSync(fd, 384);
  } catch (error) {
    if (MODE_UNSUPPORTED_CODES.has(error.code ?? "")) return false;
    throw error;
  }
  const after = Number(fsSync.fstatSync(fd).mode) & 511;
  if (after === before) return false;
  fsSync.fchmodSync(fd, before);
  return true;
}
function verifyPrivateTempFile(fd, tempPath, label, operations, modeEnforced = true) {
  const fdStats = descriptorStats(fd, operations);
  let pathStats;
  try {
    pathStats = pathnameStats(tempPath, operations);
  } catch {
    throw new Error(`${label} temporary file was replaced before rename`);
  }
  const isWindows = process.platform === "win32";
  const isPrivateRegularSingleLink = (stats) => stats.isFile() && (isWindows ? Number(stats.nlink) <= 1 : Number(stats.nlink) === 1) && (isWindows || !modeEnforced || (Number(stats.mode) & 511) === 384);
  if (!isPrivateRegularSingleLink(fdStats) || !isPrivateRegularSingleLink(pathStats)) {
    throw new Error(
      `${label} temporary file must be a private regular single-link file`
    );
  }
  if (!sameFileIdentity(fileIdentityOf(fdStats), fileIdentityOf(pathStats))) {
    throw new Error(`${label} temporary file was replaced before rename`);
  }
}
function verifyPublishedFile(fd, filePath, label, operations) {
  const fdStats = descriptorStats(fd, operations);
  let pathStats;
  try {
    pathStats = pathnameStats(filePath, operations);
  } catch {
    throw new Error(`${label} target was replaced at publication`);
  }
  if (!pathStats.isFile() || !sameFileIdentity(fileIdentityOf(fdStats), fileIdentityOf(pathStats))) {
    throw new Error(`${label} target was replaced at publication`);
  }
}
function preservePriorTarget(filePath, operations) {
  const backupPath = `${filePath}.rollback.${crypto.randomUUID()}`;
  try {
    const stats = (operations?.lstat ?? fsSync.lstatSync)(filePath);
    const isWindows = process.platform === "win32";
    if (!stats.isFile() || (isWindows ? stats.nlink > 1 : stats.nlink !== 1)) {
      return null;
    }
    (operations?.link ?? fsSync.linkSync)(filePath, backupPath);
    return backupPath;
  } catch (error) {
    if (error.code !== "ENOENT") {
      try {
        (operations?.unlink ?? fsSync.unlinkSync)(backupPath);
      } catch {
      }
    }
    return null;
  }
}
function descriptorStats(fd, operations) {
  return operations ? fsSync.fstatSync(fd) : fsSync.fstatSync(fd, { bigint: true });
}
function pathnameStats(filePath, operations) {
  return operations ? operations.lstat(filePath) : fsSync.lstatSync(filePath, { bigint: true });
}
function fileIdentityOf(stats) {
  return { dev: BigInt(stats.dev), ino: BigInt(stats.ino) };
}
function sameFileIdentity(a, b) {
  if (a.ino !== b.ino) return false;
  const isWindows = process.platform === "win32";
  if (isWindows && (a.dev === 0n || b.dev === 0n)) {
    return true;
  }
  return a.dev === b.dev;
}
function currentFileIdentity(filePath, operations) {
  try {
    return fileIdentityOf(pathnameStats(filePath, operations));
  } catch {
    return null;
  }
}
function descriptorIdentity(fd, operations) {
  try {
    return fileIdentityOf(descriptorStats(fd, operations));
  } catch {
    return null;
  }
}
function rollbackPriorTarget(filePath, backupPath, expectedIdentity, operations) {
  if (expectedIdentity === null) return;
  const current = currentFileIdentity(filePath, operations);
  if (current === null) return;
  if (expectedIdentity !== null && !sameFileIdentity(current, expectedIdentity)) {
    return;
  }
  try {
    if (backupPath === null) {
      (operations?.unlink ?? fsSync.unlinkSync)(filePath);
    } else {
      (operations?.rename ?? fsSync.renameSync)(backupPath, filePath);
    }
  } catch {
  }
}
function removeBackup(backupPath, operations) {
  if (backupPath === null) return;
  try {
    (operations?.unlink ?? fsSync.unlinkSync)(backupPath);
  } catch {
  }
}
function atomicWriteBatchSync(writes, hooks) {
  if (writes.length > ATOMIC_BATCH_MAX_WRITES) {
    throw new Error(`Atomic batch exceeds ${ATOMIC_BATCH_MAX_WRITES} writes`);
  }
  const targets = /* @__PURE__ */ new Set();
  let totalBytes = 0;
  const pending = writes.map((write) => {
    if (!write.path || typeof write.content !== "string") {
      throw new TypeError("Atomic batch writes require a path and string content");
    }
    if (write.mode !== void 0 && (!Number.isInteger(write.mode) || write.mode < 0 || write.mode > 511)) {
      throw new RangeError("Atomic batch write mode must be a valid file mode");
    }
    if (targets.has(write.path)) {
      throw new Error(`Atomic batch contains duplicate target: ${write.path}`);
    }
    targets.add(write.path);
    totalBytes += Buffer.byteLength(write.content, "utf-8");
    if (totalBytes > ATOMIC_BATCH_MAX_CONTENT_BYTES) {
      throw new Error(`Atomic batch exceeds ${ATOMIC_BATCH_MAX_CONTENT_BYTES} bytes`);
    }
    const dir = path.dirname(write.path);
    ensureDirSync(dir);
    return {
      ...write,
      dir,
      tempPath: path.join(dir, `.${path.basename(write.path)}.tmp.${crypto.randomUUID()}`),
      fd: null,
      backupPath: null
    };
  });
  const renamedDirectories = /* @__PURE__ */ new Set();
  try {
    for (const write of pending) {
      const fd = fsSync.openSync(write.tempPath, "wx", 384);
      write.fd = fd;
      const modeEnforced = privateModeEnforced(fd);
      try {
        writeAllSync(fd, write.content, "atomic batch write");
        fsSync.fsyncSync(fd);
        verifyPrivateTempFile(fd, write.tempPath, "atomic batch write", void 0, modeEnforced);
      } catch (error) {
        fsSync.closeSync(fd);
        write.fd = null;
        throw error;
      }
    }
    for (const write of pending) {
      if (write.fd === null) {
        throw new Error("atomic batch write descriptor was closed before rename");
      }
      write.backupPath = preservePriorTarget(write.path);
      hooks?.beforeRename?.({ fd: write.fd, tempPath: write.tempPath });
      renameSyncWithRetry(write.tempPath, write.path, fsSync.renameSync);
      let publishedIdentity = null;
      try {
        verifyPublishedFile(write.fd, write.path, "atomic batch write");
        publishedIdentity = descriptorIdentity(write.fd);
        if (write.mode !== void 0 && write.mode !== 384) {
          fsSync.chmodSync(write.path, write.mode);
        }
        hooks?.afterRename?.();
        verifyPublishedFile(write.fd, write.path, "atomic batch write");
      } catch (error) {
        rollbackPriorTarget(
          write.path,
          write.backupPath,
          publishedIdentity
        );
        throw error;
      }
      fsSync.closeSync(write.fd);
      write.fd = null;
      removeBackup(write.backupPath);
      write.backupPath = null;
      renamedDirectories.add(write.dir);
    }
    for (const dir of renamedDirectories) {
      try {
        const dirFd = fsSync.openSync(dir, "r");
        try {
          fsSync.fsyncSync(dirFd);
        } finally {
          fsSync.closeSync(dirFd);
        }
      } catch {
      }
    }
  } finally {
    for (const write of pending) {
      if (write.fd !== null) {
        try {
          fsSync.closeSync(write.fd);
        } catch {
        }
        write.fd = null;
      }
      removeBackup(write.backupPath);
      write.backupPath = null;
      try {
        fsSync.unlinkSync(write.tempPath);
      } catch {
      }
    }
  }
}
var fsSync, path, crypto, MODE_UNSUPPORTED_CODES, ATOMIC_BATCH_MAX_WRITES, ATOMIC_BATCH_MAX_CONTENT_BYTES;
var init_atomic_write = __esm({
  "src/lib/atomic-write.ts"() {
    "use strict";
    fsSync = __toESM(require("fs"), 1);
    path = __toESM(require("path"), 1);
    crypto = __toESM(require("crypto"), 1);
    MODE_UNSUPPORTED_CODES = /* @__PURE__ */ new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EINVAL"]);
    ATOMIC_BATCH_MAX_WRITES = 64;
    ATOMIC_BATCH_MAX_CONTENT_BYTES = 1024 * 1024;
  }
});

// src/utils/config-dir.ts
var init_config_dir = __esm({
  "src/utils/config-dir.ts"() {
    "use strict";
  }
});

// src/utils/encode-project-path.ts
var init_encode_project_path = __esm({
  "src/utils/encode-project-path.ts"() {
    "use strict";
  }
});

// src/lib/worktree-paths.ts
function callerVisibleTrustedRootLabel(trustedRoot) {
  const label = (0, import_path8.basename)(trustedRoot);
  return label.length > 0 ? label : "current repository";
}
function attachCanonicalWorkingDirectoryRoots(target, providedRoot, trustedRoot) {
  canonicalWorkingDirectoryRoots.set(target, { providedRoot, trustedRoot });
}
function canonicalRootAliases(root) {
  if (root.length === 0) {
    return [];
  }
  const aliases = /* @__PURE__ */ new Set([root]);
  try {
    aliases.add((0, import_url4.pathToFileURL)(root).href);
  } catch {
  }
  try {
    const real = (0, import_fs8.realpathSync)(root);
    aliases.add(real);
    aliases.add((0, import_url4.pathToFileURL)(real).href);
  } catch {
  }
  if (import_path8.sep === "\\") {
    aliases.add(root.replaceAll("\\", "/"));
  }
  return [...aliases].sort((a, b) => b.length - a.length);
}
function redactCanonicalRoots(text, providedRoot, trustedRoot) {
  let redacted = text;
  const roots = [...canonicalRootAliases(providedRoot), ...canonicalRootAliases(trustedRoot)].sort((a, b) => b.length - a.length);
  for (const root of roots) {
    redacted = redacted.split(root).join("<redacted>");
  }
  return redacted;
}
function redactErrorStack(stack, providedRoot, trustedRoot) {
  const newline = stack.includes("\r\n") ? "\r\n" : "\n";
  const lines = stack.split(/\r?\n/);
  if (lines.length <= 1) {
    return stack;
  }
  const [header, ...frames] = lines;
  return [header, ...frames.map((frame) => redactCanonicalRoots(frame, providedRoot, trustedRoot))].join(newline);
}
var import_node_async_hooks, import_fs8, import_path8, import_url4, canonicalWorkingDirectoryRoots, worktreePathRenderScope, projectIdentifierOperationScope, ForeignWorkingDirectoryError;
var init_worktree_paths = __esm({
  "src/lib/worktree-paths.ts"() {
    "use strict";
    import_node_async_hooks = require("node:async_hooks");
    import_fs8 = require("fs");
    import_path8 = require("path");
    import_url4 = require("url");
    init_regular_file();
    init_config_dir();
    init_encode_project_path();
    canonicalWorkingDirectoryRoots = /* @__PURE__ */ new WeakMap();
    worktreePathRenderScope = new import_node_async_hooks.AsyncLocalStorage();
    projectIdentifierOperationScope = new import_node_async_hooks.AsyncLocalStorage();
    ForeignWorkingDirectoryError = class extends Error {
      callerLabel;
      constructor(providedRoot, trustedRoot, callerLabel) {
        super(
          `workingDirectory '${callerLabel}' belongs to a different repository than '${callerVisibleTrustedRootLabel(trustedRoot)}' and was not used. Cross-repository access is not permitted; pass a path inside the current repository or start the session there.`
        );
        this.name = "ForeignWorkingDirectoryError";
        this.callerLabel = callerLabel;
        attachCanonicalWorkingDirectoryRoots(this, providedRoot, trustedRoot);
        Object.defineProperty(this, "stack", {
          value: redactErrorStack(this.stack ?? `${this.name}: ${this.message}`, providedRoot, trustedRoot),
          enumerable: false,
          configurable: true,
          writable: true
        });
      }
      toJSON() {
        return {
          name: this.name,
          message: this.message,
          callerLabel: this.callerLabel
        };
      }
      [/* @__PURE__ */ Symbol.for("nodejs.util.inspect.custom")]() {
        return this.stack ?? `${this.name}: ${this.message}`;
      }
    };
  }
});

// src/tools/lsp/daemon/protocol.ts
function encodeMessage(message) {
  return JSON.stringify(message) + "\n";
}
function parseResponse(line) {
  let value;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  const parsed = responseSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
function parseRequest(line) {
  let value;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  const parsed = requestSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
var import_string_decoder, LSP_DAEMON_PROTOCOL_VERSION, LSP_DAEMON_MAX_LINE_LENGTH, LineReader, responseSchema, requestSchema;
var init_protocol = __esm({
  "src/tools/lsp/daemon/protocol.ts"() {
    "use strict";
    import_string_decoder = require("string_decoder");
    init_zod();
    LSP_DAEMON_PROTOCOL_VERSION = 2;
    LSP_DAEMON_MAX_LINE_LENGTH = 8 * 1024 * 1024;
    LineReader = class {
      decoder = new import_string_decoder.StringDecoder("utf8");
      buffered = "";
      push(chunk) {
        this.buffered += this.decoder.write(chunk);
        const lines = [];
        let start = 0;
        let newline = this.buffered.indexOf("\n");
        while (newline !== -1) {
          if (newline - start > LSP_DAEMON_MAX_LINE_LENGTH) {
            throw new Error(`LSP daemon message exceeds ${LSP_DAEMON_MAX_LINE_LENGTH} characters`);
          }
          lines.push(this.buffered.slice(start, newline));
          start = newline + 1;
          newline = this.buffered.indexOf("\n", start);
        }
        if (start > 0) this.buffered = this.buffered.slice(start);
        if (this.buffered.length > LSP_DAEMON_MAX_LINE_LENGTH) {
          throw new Error(`LSP daemon message exceeds ${LSP_DAEMON_MAX_LINE_LENGTH} characters`);
        }
        return lines;
      }
    };
    responseSchema = external_exports.union([
      external_exports.object({ id: external_exports.string(), result: external_exports.unknown().refine((value) => value !== void 0) }).strict(),
      external_exports.object({ id: external_exports.string(), error: external_exports.string() }).strict()
    ]);
    requestSchema = external_exports.union([
      external_exports.object({ id: external_exports.string(), method: external_exports.literal("attach") }).strict(),
      external_exports.object({ id: external_exports.string(), method: external_exports.literal("cancel") }).strict(),
      external_exports.object({
        id: external_exports.string(),
        method: external_exports.literal("call"),
        tool: external_exports.string(),
        args: external_exports.record(external_exports.unknown()),
        context: external_exports.object({ groupedOutput: external_exports.boolean(), cwd: external_exports.string() }).strict()
      }).strict()
    ]);
  }
});

// src/tools/lsp/daemon/client.ts
function isLspDaemonEnabled() {
  return process.env.OMC_LSP_DAEMON === "1";
}
function resolvePathArguments(args, cwd) {
  const resolved = { ...args };
  for (const key of PATH_ARGUMENTS) {
    const value = resolved[key];
    if (typeof value === "string") resolved[key] = path2.resolve(cwd, value);
  }
  return resolved;
}
function toError(error) {
  try {
    return error instanceof Error ? error : new Error(String(error));
  } catch {
    return new Error("Unknown error");
  }
}
var net, path2, import_crypto, LSP_DAEMON_CALL_TIMEOUT_MS, ATTACH_TIMEOUT_MS, PATH_ARGUMENTS, ATTACH_METADATA_SCHEMA, TOOL_RESULT_SCHEMA, LspDaemonUnavailableError, LspDaemonConnection;
var init_client = __esm({
  "src/tools/lsp/daemon/client.ts"() {
    "use strict";
    net = __toESM(require("net"), 1);
    path2 = __toESM(require("path"), 1);
    import_crypto = require("crypto");
    init_zod();
    init_protocol();
    LSP_DAEMON_CALL_TIMEOUT_MS = 12e4;
    ATTACH_TIMEOUT_MS = 5e3;
    PATH_ARGUMENTS = ["file", "directory"];
    ATTACH_METADATA_SCHEMA = external_exports.object({
      pid: external_exports.number(),
      protocol: external_exports.number()
    });
    TOOL_RESULT_SCHEMA = external_exports.object({
      content: external_exports.array(external_exports.object({ type: external_exports.literal("text"), text: external_exports.string() })),
      isError: external_exports.boolean().optional()
    });
    LspDaemonUnavailableError = class extends Error {
      /** Whether the call had already been sent to the daemon when the connection failed. */
      dispatched;
      constructor(message, dispatched = false) {
        super(message);
        this.name = "LspDaemonUnavailableError";
        this.dispatched = dispatched;
      }
    };
    LspDaemonConnection = class _LspDaemonConnection {
      pid;
      socket;
      reader;
      pending = /* @__PURE__ */ new Map();
      closed = false;
      constructor(socket, reader, pid) {
        this.socket = socket;
        this.reader = reader;
        this.pid = pid;
        socket.on("data", (chunk) => this.onData(chunk));
        socket.on(
          "error",
          (error) => this.failAll(new LspDaemonUnavailableError(`LSP daemon connection error: ${error.message}`))
        );
        socket.on("end", () => {
          this.failAll(new LspDaemonUnavailableError("LSP daemon connection ended"));
          socket.destroy();
        });
        socket.on("close", () => this.failAll(new LspDaemonUnavailableError("LSP daemon connection closed")));
        socket.unref();
      }
      get isClosed() {
        return this.closed;
      }
      /** Connects to the daemon and attaches; the attached connection keeps the daemon alive until closed. */
      static attach(socketPath) {
        return new Promise((resolve11, reject) => {
          const socket = net.createConnection({ path: socketPath });
          const reader = new LineReader();
          const id = (0, import_crypto.randomUUID)();
          let settled = false;
          let deadline;
          const fail = (error) => {
            if (settled) return;
            settled = true;
            if (deadline !== void 0) clearTimeout(deadline);
            socket.destroy();
            reject(error);
          };
          const lost = (reason) => fail(new LspDaemonUnavailableError(`${reason} at ${socketPath}`));
          deadline = setTimeout(
            () => lost(`LSP daemon did not answer the attach within ${ATTACH_TIMEOUT_MS} ms`),
            ATTACH_TIMEOUT_MS
          );
          socket.once("error", (error) => lost(`cannot reach LSP daemon: ${error.message}`));
          socket.once("close", () => lost("LSP daemon closed the connection during the attach"));
          socket.once("end", () => lost("LSP daemon ended the connection during the attach"));
          socket.once("connect", () => socket.write(encodeMessage({ id, method: "attach" })));
          const onHandshake = (chunk) => {
            if (settled) return;
            let lines;
            try {
              lines = reader.push(chunk);
            } catch (error) {
              fail(new LspDaemonUnavailableError(`LSP daemon sent a malformed attach response: ${toError(error).message}`));
              return;
            }
            const line = lines.shift();
            if (line === void 0) return;
            socket.removeListener("data", onHandshake);
            const response = parseResponse(line);
            if (!response || response.id !== id) {
              fail(new LspDaemonUnavailableError("LSP daemon sent an invalid attach response"));
              return;
            }
            if ("error" in response) {
              fail(new LspDaemonUnavailableError(`LSP daemon refused the attach: ${response.error}`));
              return;
            }
            const metadata = ATTACH_METADATA_SCHEMA.safeParse(response.result);
            if (!metadata.success) {
              fail(new LspDaemonUnavailableError("LSP daemon sent an invalid attach response"));
              return;
            }
            if (metadata.data.protocol !== LSP_DAEMON_PROTOCOL_VERSION) {
              fail(
                new LspDaemonUnavailableError(
                  `LSP daemon speaks protocol version ${metadata.data.protocol}; expected ${LSP_DAEMON_PROTOCOL_VERSION}`
                )
              );
              return;
            }
            settled = true;
            if (deadline !== void 0) clearTimeout(deadline);
            const connection = new _LspDaemonConnection(socket, reader, metadata.data.pid);
            resolve11(connection);
            connection.handleLines(lines);
          };
          socket.on("data", onHandshake);
        });
      }
      /** Runs one LSP tool on the daemon. Rejects on a tool error, on cancel, on timeout, or when the connection is lost. */
      call(tool, args, options) {
        if (this.closed) {
          return Promise.reject(new LspDaemonUnavailableError("LSP daemon connection is closed"));
        }
        if (options.signal?.aborted) {
          return Promise.reject(new Error(`LSP call ${tool} cancelled`));
        }
        const id = (0, import_crypto.randomUUID)();
        const timeoutMs = options.timeoutMs ?? LSP_DAEMON_CALL_TIMEOUT_MS;
        return new Promise((resolve11, reject) => {
          const { context } = options;
          let payload;
          try {
            const envelope = JSON.stringify({ id, method: "call", tool, args: resolvePathArguments(args, context.cwd), context });
            if (envelope.length > LSP_DAEMON_MAX_LINE_LENGTH) {
              reject(new Error(`LSP call ${tool} exceeds ${LSP_DAEMON_MAX_LINE_LENGTH} characters`));
              return;
            }
            const serializedArgs = JSON.parse(envelope).args;
            if (typeof serializedArgs !== "object" || serializedArgs === null || Array.isArray(serializedArgs)) {
              reject(new Error(`LSP call ${tool} arguments must serialize to an object`));
              return;
            }
            payload = JSON.stringify({
              id,
              method: "call",
              tool,
              args: resolvePathArguments(serializedArgs, context.cwd),
              context
            });
            if (payload.length > LSP_DAEMON_MAX_LINE_LENGTH) {
              reject(new Error(`LSP call ${tool} exceeds ${LSP_DAEMON_MAX_LINE_LENGTH} characters`));
              return;
            }
          } catch (error) {
            reject(new Error(`LSP call ${tool} cannot be encoded: ${toError(error).message}`));
            return;
          }
          if (options.signal?.aborted) {
            reject(new Error(`LSP call ${tool} cancelled`));
            return;
          }
          const settle = (outcome) => {
            clearTimeout(timer);
            options.signal?.removeEventListener("abort", onAbort);
            this.pending.delete(id);
            this.updateSocketRef();
            if (outcome instanceof Error) {
              reject(outcome);
              return;
            }
            if ("error" in outcome) {
              reject(new Error(outcome.error));
              return;
            }
            const result = TOOL_RESULT_SCHEMA.safeParse(outcome.result);
            if (!result.success) {
              reject(new Error(`LSP daemon returned an invalid result for ${tool}`));
              return;
            }
            resolve11(result.data);
          };
          const abandon = (error) => {
            if (!this.pending.has(id)) return;
            this.send({ id, method: "cancel" });
            settle(error);
          };
          const onAbort = () => abandon(new Error(`LSP call ${tool} cancelled`));
          const timer = setTimeout(
            () => abandon(new Error(`LSP call ${tool} timed out after ${timeoutMs} ms`)),
            timeoutMs
          );
          this.pending.set(id, settle);
          options.signal?.addEventListener("abort", onAbort, { once: true });
          this.updateSocketRef();
          try {
            this.writeLine(payload);
          } catch (error) {
            settle(new LspDaemonUnavailableError(`cannot send LSP call: ${toError(error).message}`, true));
          }
        });
      }
      close() {
        if (this.closed) return;
        this.failAll(new LspDaemonUnavailableError("LSP daemon connection closed"));
        this.socket.destroy();
      }
      onData(chunk) {
        let lines;
        try {
          lines = this.reader.push(chunk);
        } catch (error) {
          this.socket.destroy();
          this.failAll(new LspDaemonUnavailableError(`LSP daemon sent a malformed message: ${toError(error).message}`));
          return;
        }
        this.handleLines(lines);
      }
      handleLines(lines) {
        for (const line of lines) {
          const response = parseResponse(line);
          if (!response) {
            this.socket.destroy();
            this.failAll(new LspDaemonUnavailableError("LSP daemon sent a malformed message"));
            return;
          }
          this.pending.get(response.id)?.(response);
        }
      }
      send(message) {
        this.writeLine(JSON.stringify(message));
      }
      writeLine(payload) {
        this.socket.write(payload + "\n");
      }
      updateSocketRef() {
        if (this.closed) return;
        if (this.pending.size > 0) this.socket.ref();
        else this.socket.unref();
      }
      failAll(error) {
        this.closed = true;
        const settles = [...this.pending.values()];
        this.pending.clear();
        const dispatchedError = error instanceof LspDaemonUnavailableError ? new LspDaemonUnavailableError(error.message, true) : error;
        for (const settle of settles) settle(dispatchedError);
      }
    };
  }
});

// src/tools/python-repl/paths.ts
function isSecureRuntimeDir(dir) {
  if (!path3.isAbsolute(dir)) return false;
  try {
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    if (stat.uid !== process.getuid?.()) return false;
    if ((stat.mode & 511) !== 448) return false;
    return true;
  } catch {
    return false;
  }
}
function getRuntimeDir() {
  const xdgRuntime = process.env.XDG_RUNTIME_DIR;
  if (xdgRuntime && isSecureRuntimeDir(xdgRuntime)) {
    return path3.join(xdgRuntime, "omc");
  }
  const platform = process.platform;
  if (platform === "darwin") {
    return path3.join(os.homedir(), "Library", "Caches", "omc", "runtime");
  } else if (platform === "linux") {
    return perUserRuntimeDir("/tmp");
  } else if (platform === "win32") {
    return path3.join(os.tmpdir(), "omc", "runtime");
  }
  return perUserRuntimeDir(os.tmpdir());
}
function perUserRuntimeDir(base) {
  const uid = process.getuid?.();
  const user = uid !== void 0 ? String(uid) : os.userInfo().username.replace(/[^A-Za-z0-9_.-]/g, "_");
  const userRoot = path3.join(base, `omc-${user}`);
  ensurePrivateDir(userRoot);
  const dir = path3.join(userRoot, "runtime");
  ensurePrivateDir(dir);
  return dir;
}
function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 448 });
  const entry = fs.lstatSync(dir);
  if (entry.isDirectory() && entry.uid === process.getuid?.()) {
    fs.chmodSync(dir, 448);
  }
  if (!isSecureRuntimeDir(dir)) {
    throw new Error(`${dir} is not a private directory owned by this user`);
  }
}
function shortenSessionId(sessionId) {
  return crypto2.createHash("sha256").update(sessionId).digest("hex").slice(0, SHORT_SESSION_ID_LENGTH);
}
function getSessionDir(sessionId) {
  const shortId = shortenSessionId(sessionId);
  return path3.join(getRuntimeDir(), shortId);
}
function getSessionLockPath(sessionId) {
  return path3.join(getSessionDir(sessionId), "session.lock");
}
var fs, path3, os, crypto2, SHORT_SESSION_ID_LENGTH;
var init_paths = __esm({
  "src/tools/python-repl/paths.ts"() {
    "use strict";
    fs = __toESM(require("fs"), 1);
    path3 = __toESM(require("path"), 1);
    os = __toESM(require("os"), 1);
    crypto2 = __toESM(require("crypto"), 1);
    SHORT_SESSION_ID_LENGTH = 12;
  }
});

// src/platform/process-utils.ts
function remainingDeadlineMs(deadlineAt) {
  if (deadlineAt === void 0) return void 0;
  return Math.max(0, deadlineAt - Date.now());
}
function isDeadlineExceeded(deadlineAt) {
  return deadlineAt !== void 0 && remainingDeadlineMs(deadlineAt) === 0;
}
async function getProcessStartTime(pid, deadlineAt) {
  if (!Number.isInteger(pid) || pid <= 0 || isDeadlineExceeded(deadlineAt)) return void 0;
  if (process.platform === "win32") {
    return getProcessStartTimeWindows(pid, deadlineAt);
  } else if (process.platform === "darwin") {
    return getProcessStartTimeMacOS(pid, deadlineAt);
  } else if (process.platform === "linux") {
    return getProcessStartTimeLinux(pid, deadlineAt);
  }
  return void 0;
}
async function getProcessStartTimeWindows(pid, deadlineAt) {
  try {
    const { stdout } = await execFileAsync("wmic", [
      "process",
      "where",
      `ProcessId=${pid}`,
      "get",
      "CreationDate",
      "/format:csv"
    ], { timeout: Math.max(1, Math.min(5e3, remainingDeadlineMs(deadlineAt) ?? 5e3)), windowsHide: true });
    const wmicTime = parseWmicCreationDate(stdout);
    if (wmicTime !== void 0) return wmicTime;
  } catch {
  }
  if (isDeadlineExceeded(deadlineAt)) return void 0;
  const cimTime = await getProcessStartTimeWindowsPowerShellCim(pid, deadlineAt);
  if (cimTime !== void 0) return cimTime;
  return isDeadlineExceeded(deadlineAt) ? void 0 : getProcessStartTimeWindowsPowerShellProcess(pid, deadlineAt);
}
function parseWmicCreationDate(stdout) {
  const lines = stdout.trim().split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) return void 0;
  const candidate = lines.find((line) => /,\d{14}/.test(line)) ?? lines[1];
  const match = candidate.match(/,(\d{14})/);
  if (!match) return void 0;
  const d = match[1];
  const date = new Date(
    parseInt(d.slice(0, 4), 10),
    parseInt(d.slice(4, 6), 10) - 1,
    parseInt(d.slice(6, 8), 10),
    parseInt(d.slice(8, 10), 10),
    parseInt(d.slice(10, 12), 10),
    parseInt(d.slice(12, 14), 10)
  );
  const value = date.getTime();
  return Number.isNaN(value) ? void 0 : value;
}
function parseWindowsEpochMilliseconds(stdout) {
  const match = stdout.trim().match(/-?\d+/);
  if (!match) return void 0;
  const value = parseInt(match[0], 10);
  return Number.isFinite(value) ? value : void 0;
}
async function getProcessStartTimeWindowsPowerShellCim(pid, deadlineAt) {
  try {
    const { stdout } = await execFileAsync(
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}" -ErrorAction Stop; if ($p -and $p.CreationDate) { [DateTimeOffset]$p.CreationDate | ForEach-Object { $_.ToUnixTimeMilliseconds() } }`
      ],
      { timeout: Math.max(1, Math.min(5e3, remainingDeadlineMs(deadlineAt) ?? 5e3)), windowsHide: true }
    );
    return parseWindowsEpochMilliseconds(stdout);
  } catch {
    return void 0;
  }
}
async function getProcessStartTimeWindowsPowerShellProcess(pid, deadlineAt) {
  try {
    const { stdout } = await execFileAsync(
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p -and $p.StartTime) { [DateTimeOffset]$p.StartTime | ForEach-Object { $_.ToUnixTimeMilliseconds() } }`
      ],
      { timeout: Math.max(1, Math.min(5e3, remainingDeadlineMs(deadlineAt) ?? 5e3)), windowsHide: true }
    );
    return parseWindowsEpochMilliseconds(stdout);
  } catch {
    return void 0;
  }
}
async function getProcessStartTimeMacOS(pid, deadlineAt) {
  try {
    const { stdout } = await execFileAsync("ps", ["-p", String(pid), "-o", "lstart="], {
      env: { ...process.env, LC_ALL: "C" },
      timeout: Math.max(1, Math.min(5e3, remainingDeadlineMs(deadlineAt) ?? 5e3)),
      windowsHide: true
    });
    const date = new Date(stdout.trim());
    return isNaN(date.getTime()) ? void 0 : date.getTime();
  } catch {
    return void 0;
  }
}
async function getProcessStartTimeLinux(pid, deadlineAt) {
  if (isDeadlineExceeded(deadlineAt)) return void 0;
  try {
    const stat = await fsPromises.readFile(`/proc/${pid}/stat`, "utf8");
    const closeParen = stat.lastIndexOf(")");
    if (closeParen === -1) return void 0;
    const fields = stat.substring(closeParen + 2).split(" ");
    const startTime = parseInt(fields[19], 10);
    return isNaN(startTime) ? void 0 : startTime;
  } catch {
    return void 0;
  }
}
var import_child_process6, import_util4, fsPromises, execFileAsync;
var init_process_utils = __esm({
  "src/platform/process-utils.ts"() {
    "use strict";
    import_child_process6 = require("child_process");
    import_util4 = require("util");
    fsPromises = __toESM(require("fs/promises"), 1);
    execFileAsync = (0, import_util4.promisify)(import_child_process6.execFile);
  }
});

// src/platform/index.ts
var PLATFORM;
var init_platform = __esm({
  "src/platform/index.ts"() {
    "use strict";
    init_process_utils();
    PLATFORM = process.platform;
  }
});

// src/tools/python-repl/session-lock.ts
function isValidPid(pid) {
  return typeof pid === "number" && Number.isInteger(pid) && pid > 0;
}
async function getCurrentProcessStartTime() {
  return getProcessStartTime(process.pid);
}
async function isProcessAlive(pid, recordedStartTime) {
  if (!isValidPid(pid)) return false;
  if (process.platform === "linux") {
    const currentStartTime = await getProcessStartTime(pid);
    if (currentStartTime === void 0) return false;
    if (recordedStartTime !== void 0 && currentStartTime !== recordedStartTime) {
      return false;
    }
    return true;
  } else if (process.platform === "darwin") {
    try {
      const { stdout } = await execFileAsync2("ps", ["-p", String(pid), "-o", "pid="], {
        env: { ...process.env, LC_ALL: "C" }
      });
      if (stdout.trim() === "") return false;
      if (recordedStartTime !== void 0) {
        const currentStartTime = await getProcessStartTime(pid);
        if (currentStartTime === void 0) {
          return false;
        }
        if (currentStartTime !== recordedStartTime) {
          return false;
        }
      }
      return true;
    } catch {
      return false;
    }
  } else if (process.platform === "win32") {
    const exists = await isWindowsProcessAlive(pid);
    if (!exists) {
      return false;
    }
    if (recordedStartTime !== void 0) {
      const currentStartTime = await getProcessStartTime(pid);
      if (currentStartTime !== void 0 && currentStartTime !== recordedStartTime) {
        return false;
      }
    }
    return true;
  }
  return true;
}
async function isWindowsProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return isWindowsProcessAlivePowerShell(pid);
  }
}
async function isWindowsProcessAlivePowerShell(pid) {
  try {
    const { stdout } = await execFileAsync2(
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}" -ErrorAction SilentlyContinue; if (-not $p) { $p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue }; if ($p) { '1' }`
      ],
      { timeout: 5e3, windowsHide: true }
    );
    return stdout.trim() === "1";
  } catch {
    return false;
  }
}
async function openNoFollow(filePath, flags, mode) {
  const O_NOFOLLOW = fsSync2.constants.O_NOFOLLOW ?? 0;
  const flagsWithNoFollow = flags | O_NOFOLLOW;
  try {
    return await fs2.open(filePath, flagsWithNoFollow, mode);
  } catch (err) {
    if (err.code === "ELOOP") {
      throw new LockError(`Lock file is a symlink: ${filePath}`);
    }
    throw err;
  }
}
async function readFileNoFollow(filePath) {
  try {
    const stat = await fs2.lstat(filePath);
    if (stat.isSymbolicLink()) {
      throw new LockError(`Lock file is a symlink: ${filePath}`);
    }
  } catch (err) {
    if (err.code === "ENOENT") {
      throw err;
    }
    if (err instanceof LockError) {
      throw err;
    }
  }
  return fs2.readFile(filePath, "utf8");
}
async function readLockFile(lockPath) {
  try {
    const content = await readFileNoFollow(lockPath);
    const lockInfo = JSON.parse(content);
    if (!lockInfo.lockId || !isValidPid(lockInfo.pid) || !lockInfo.hostname || !lockInfo.acquiredAt || !Number.isFinite(Date.parse(lockInfo.acquiredAt))) {
      return null;
    }
    return lockInfo;
  } catch {
    return null;
  }
}
async function isAbandonedUnusableLock(lockPath) {
  let content;
  try {
    const stat = await fs2.lstat(lockPath);
    if (Date.now() - stat.mtimeMs < REMOTE_LOCK_STALE_AGE_MS) {
      return false;
    }
    content = await readFileNoFollow(lockPath);
  } catch {
    return false;
  }
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch {
    return true;
  }
  if (!parsed || !isValidPid(parsed.pid)) {
    return true;
  }
  if (parsed.hostname && parsed.hostname !== os2.hostname()) {
    return true;
  }
  return !await isProcessAlive(parsed.pid, parsed.processStartTime);
}
async function createLockInfo(lockId) {
  return {
    lockId,
    pid: process.pid,
    processStartTime: await getCurrentProcessStartTime(),
    hostname: os2.hostname(),
    acquiredAt: (/* @__PURE__ */ new Date()).toISOString()
  };
}
async function canBreakLock(lockInfo) {
  const age = Date.now() - new Date(lockInfo.acquiredAt).getTime();
  if (age < STALE_LOCK_AGE_MS) {
    return false;
  }
  if (lockInfo.hostname !== os2.hostname()) {
    return age > REMOTE_LOCK_STALE_AGE_MS;
  }
  const alive = await isProcessAlive(lockInfo.pid, lockInfo.processStartTime);
  return !alive;
}
function sleep(ms) {
  return new Promise((resolve11) => setTimeout(resolve11, ms));
}
var fs2, fsSync2, path4, os2, crypto3, import_child_process7, import_util5, execFileAsync2, STALE_LOCK_AGE_MS, DEFAULT_ACQUIRE_TIMEOUT_MS, LOCK_RETRY_INTERVAL_MS, REMOTE_LOCK_STALE_AGE_MS, LockTimeoutError, LockError, SessionLock;
var init_session_lock = __esm({
  "src/tools/python-repl/session-lock.ts"() {
    "use strict";
    fs2 = __toESM(require("fs/promises"), 1);
    fsSync2 = __toESM(require("fs"), 1);
    path4 = __toESM(require("path"), 1);
    os2 = __toESM(require("os"), 1);
    crypto3 = __toESM(require("crypto"), 1);
    import_child_process7 = require("child_process");
    import_util5 = require("util");
    init_atomic_write();
    init_paths();
    init_platform();
    execFileAsync2 = (0, import_util5.promisify)(import_child_process7.execFile);
    STALE_LOCK_AGE_MS = 6e4;
    DEFAULT_ACQUIRE_TIMEOUT_MS = 3e4;
    LOCK_RETRY_INTERVAL_MS = 100;
    REMOTE_LOCK_STALE_AGE_MS = 3e5;
    LockTimeoutError = class extends Error {
      constructor(lockPath, timeout, lastHolder) {
        super(
          `Failed to acquire lock within ${timeout}ms. ` + (lastHolder ? `Held by PID ${lastHolder.pid} on ${lastHolder.hostname} since ${lastHolder.acquiredAt}` : "Unknown holder") + `. Lock path: ${lockPath}`
        );
        this.lockPath = lockPath;
        this.timeout = timeout;
        this.lastHolder = lastHolder;
        this.name = "LockTimeoutError";
      }
    };
    LockError = class extends Error {
      constructor(message) {
        super(message);
        this.name = "LockError";
      }
    };
    SessionLock = class {
      lockPath;
      lockId;
      held = false;
      lockInfo = null;
      constructor(sessionId) {
        this.lockPath = getSessionLockPath(sessionId);
        this.lockId = crypto3.randomUUID();
      }
      /**
       * Acquire lock with timeout (default 30s).
       * Blocks until lock is acquired or timeout is reached.
       *
       * @param timeout - Maximum time to wait in milliseconds
       * @param signal - Ends the wait early; the lock is then not held and the call throws LockError
       * @throws LockTimeoutError if lock cannot be acquired within timeout
       */
      async acquire(timeout = DEFAULT_ACQUIRE_TIMEOUT_MS, signal) {
        if (this.held) {
          throw new LockError("Lock already held by this instance");
        }
        const startTime = Date.now();
        let lastHolder;
        while (Date.now() - startTime < timeout) {
          if (signal?.aborted) throw new LockError("Lock wait cancelled");
          const result = await this.tryAcquire();
          if (result.acquired) {
            return;
          }
          if (result.holder) {
            lastHolder = result.holder;
          }
          await sleep(LOCK_RETRY_INTERVAL_MS);
        }
        throw new LockTimeoutError(this.lockPath, timeout, lastHolder);
      }
      /**
       * Try to acquire lock (non-blocking).
       * Returns immediately with result indicating success or failure.
       */
      async tryAcquire() {
        try {
          const existingLock = await readLockFile(this.lockPath);
          let brokeStaleLock = false;
          if (existingLock) {
            if (await canBreakLock(existingLock)) {
              try {
                await fs2.unlink(this.lockPath);
              } catch {
              }
              brokeStaleLock = true;
            } else {
              return {
                acquired: false,
                reason: "held_by_other",
                holder: existingLock
              };
            }
          } else if (await isAbandonedUnusableLock(this.lockPath)) {
            try {
              await fs2.unlink(this.lockPath);
            } catch {
            }
            brokeStaleLock = true;
          }
          const newLockInfo = await createLockInfo(this.lockId);
          try {
            ensureDirSync(path4.dirname(this.lockPath));
            const flags = fsSync2.constants.O_WRONLY | fsSync2.constants.O_CREAT | fsSync2.constants.O_EXCL;
            const lockFile = await openNoFollow(this.lockPath, flags, 420);
            try {
              await lockFile.writeFile(JSON.stringify(newLockInfo, null, 2), { encoding: "utf8" });
              await lockFile.sync();
            } finally {
              await lockFile.close();
            }
          } catch (err) {
            if (err.code === "EEXIST") {
              return {
                acquired: false,
                reason: "held_by_other"
              };
            }
            throw err;
          }
          const verifyLock = await readLockFile(this.lockPath);
          if (!verifyLock || verifyLock.lockId !== this.lockId) {
            return {
              acquired: false,
              reason: "error"
            };
          }
          this.held = true;
          this.lockInfo = newLockInfo;
          return {
            acquired: true,
            reason: brokeStaleLock ? "stale_broken" : "success"
          };
        } catch (_err) {
          return {
            acquired: false,
            reason: "error"
          };
        }
      }
      /**
       * Release held lock.
       * Safe to call multiple times - subsequent calls are no-ops.
       */
      async release() {
        if (!this.held) {
          return;
        }
        try {
          const currentLock = await readLockFile(this.lockPath);
          if (currentLock && currentLock.lockId === this.lockId) {
            await fs2.unlink(this.lockPath);
          }
        } catch {
        } finally {
          this.held = false;
          this.lockInfo = null;
        }
      }
      /**
       * Force break a stale lock.
       * USE WITH CAUTION: This will break the lock regardless of who holds it.
       * Should only be used for recovery from known stale states.
       */
      async forceBreak() {
        try {
          await fs2.unlink(this.lockPath);
        } catch (err) {
          if (err.code !== "ENOENT") {
            throw err;
          }
        }
        this.held = false;
        this.lockInfo = null;
      }
      /**
       * Check if lock is held by us.
       */
      isHeld() {
        return this.held;
      }
      /**
       * Get the lock file path.
       */
      getLockPath() {
        return this.lockPath;
      }
      /**
       * Get current lock info (if held).
       */
      getLockInfo() {
        return this.lockInfo;
      }
    };
  }
});

// src/graph/runtime/native-contained-fs.ts
function findPackageDir() {
  let directory = (0, import_node_path3.dirname)((0, import_node_url2.fileURLToPath)(importMetaUrl));
  for (; ; ) {
    const manifest = (0, import_node_path3.join)(directory, "package.json");
    if ((0, import_node_fs2.existsSync)(manifest)) {
      const metadata = JSON.parse((0, import_node_fs2.readFileSync)(manifest, "utf8"));
      if (metadata.name === "oh-my-claude-sisyphus") return directory;
    }
    const parent = (0, import_node_path3.dirname)(directory);
    if (parent === directory) return null;
    directory = parent;
  }
}
function containedFsRepairCommand() {
  const packageDir = findPackageDir();
  const script = packageDir ? (0, import_node_path3.join)(packageDir, "scripts", "postinstall-contained-fs.mjs") : (0, import_node_path3.join)("scripts", "postinstall-contained-fs.mjs");
  return `node "${script}" --repair`;
}
function getNativeContainedFs() {
  if (loaded) return loaded;
  const packageDir = findPackageDir();
  if (!packageDir) throw new Error("Cannot locate the OMC package for the contained filesystem backend");
  const binary = (0, import_node_path3.join)(packageDir, "native", `contained-fs-${process.platform}-${process.arch}.node`);
  try {
    loaded = (0, import_node_module.createRequire)(importMetaUrl)(binary);
    return loaded;
  } catch (cause) {
    throw new Error(`The contained filesystem backend is unavailable at ${binary}. Repair it with ${containedFsRepairCommand()} before running graph or team commands.`, { cause });
  }
}
var import_node_fs2, import_node_module, import_node_path3, import_node_url2, loaded;
var init_native_contained_fs = __esm({
  "src/graph/runtime/native-contained-fs.ts"() {
    "use strict";
    import_node_fs2 = require("node:fs");
    import_node_module = require("node:module");
    import_node_path3 = require("node:path");
    import_node_url2 = require("node:url");
  }
});

// src/team/state-paths.ts
var init_state_paths = __esm({
  "src/team/state-paths.ts"() {
    "use strict";
    init_worktree_paths();
  }
});

// src/team/team-owner-epoch.ts
function darwinProcessStartFromKinfo(raw, nowSeconds = Math.floor(Date.now() / 1e3)) {
  if (raw.length < 16) return null;
  const seconds = raw.readBigUInt64LE(0);
  const micros = raw.readBigUInt64LE(8);
  if (seconds < 946684800n || seconds > BigInt(nowSeconds + 86400) || micros >= 1000000n) return null;
  return `${seconds}:${micros}`;
}
function processStartIdentityForPlatform(pid, platform = process.platform, exec = import_node_child_process.execFileSync, timeoutMs) {
  return probeProcessStartIdentityForPlatform(pid, platform, exec, import_fs10.readFileSync, false, timeoutMs).identity;
}
function darwinProcessStartIdentityFromNative(pid) {
  try {
    const native = getNativeContainedFs();
    if (typeof native.processStartTime !== "function") return null;
    const started = native.processStartTime(pid);
    if (!started || typeof started !== "object" || Array.isArray(started) || !Number.isSafeInteger(started.seconds) || started.seconds < 946684800 || started.seconds > Math.floor(Date.now() / 1e3) + 86400 || !Number.isSafeInteger(started.microseconds) || started.microseconds < 1 || started.microseconds >= 1e6) return null;
    return `darwin:${started.seconds}:${started.microseconds}`;
  } catch {
    return null;
  }
}
function probeProcessStartIdentityForPlatform(pid, platform, exec, read, strict, timeoutMs) {
  if (!Number.isSafeInteger(pid) || pid < 1) return { identity: null, precise: false };
  const bound = timeoutMs === void 0 ? {} : { timeout: timeoutMs };
  try {
    if (platform === "linux") {
      const stat = read(`/proc/${pid}/stat`, "utf8");
      const close = stat.lastIndexOf(")");
      const fields = stat.slice(close + 2).trim().split(/\s+/);
      const ticks = fields[19];
      if (!ticks) return { identity: null, precise: false };
      if (!strict) return { identity: `linux:${ticks}`, precise: false };
      if (!/^[1-9]\d*$/.test(ticks)) return { identity: null, precise: false };
      const bootId = String(read("/proc/sys/kernel/random/boot_id", "utf8")).trim();
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(bootId)) {
        return { identity: null, precise: false };
      }
      return { identity: `linux:${bootId}:${ticks}`, precise: true };
    }
    if (platform === "win32") {
      const command = `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`;
      const ticks = exec(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", command],
        { encoding: "utf8", windowsHide: true, ...bound }
      ).trim();
      return /^[1-9]\d*$/.test(ticks) ? { identity: `win32:${ticks}`, precise: true } : { identity: null, precise: false };
    }
    if (platform === "darwin") {
      if (strict) {
        const identity = darwinProcessStartIdentityFromNative(pid);
        return identity ? { identity, precise: true } : { identity: null, precise: false };
      }
      try {
        const raw = exec("/usr/sbin/sysctl", ["-b", `kern.proc.pid.${pid}`], {
          encoding: null,
          maxBuffer: 1024 * 1024,
          stdio: ["ignore", "pipe", "ignore"],
          ...bound
        });
        const birth = darwinProcessStartFromKinfo(Buffer.isBuffer(raw) ? raw : Buffer.from(raw));
        if (birth) return { identity: `darwin:${birth}`, precise: true };
      } catch (error) {
        if (error.code === "ETIMEDOUT") return { identity: null, precise: false };
      }
      const started2 = exec("ps", ["-o", "lstart=", "-p", String(pid)], {
        encoding: "utf8",
        env: { ...process.env, LC_ALL: "C", LANG: "C" },
        ...bound
      }).trim();
      const startedAtMs = Date.parse(started2);
      return started2 && Number.isFinite(startedAtMs) ? { identity: `darwin:${Math.floor(startedAtMs / 1e3)}:0`, precise: false } : { identity: null, precise: false };
    }
    if (strict) return { identity: null, precise: false };
    const started = exec("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", ...bound }).trim();
    return started ? { identity: `${platform}:${started}`, precise: false } : { identity: null, precise: false };
  } catch {
    return { identity: null, precise: false };
  }
}
function isValidProcessStartIdentity(value, platform = process.platform) {
  if (typeof value !== "string" || value.length > 1024) return false;
  if (platform === "linux") return /^linux:[1-9]\d*$/.test(value);
  if (platform === "win32") return /^win32:[1-9]\d*$/.test(value);
  if (platform === "darwin") {
    const match = /^darwin:([1-9]\d*):(\d+)$/.exec(value);
    return match !== null && Number(match[2]) < 1e6;
  }
  const separator = value.indexOf(":");
  return separator > 0 && value.slice(0, separator) === platform && value.slice(separator + 1).length > 0 && !/[\u0000-\u001f\u007f]/.test(value.slice(separator + 1));
}
function currentProcessStartIdentity(pid = process.pid, timeoutMs) {
  return processStartIdentityForPlatform(pid, process.platform, import_node_child_process.execFileSync, timeoutMs);
}
function processStartIdentitiesMayMatch(recorded, observed) {
  if (recorded === observed) return true;
  const recordedDarwin = /^darwin:([1-9]\d*):(\d+)$/.exec(recorded);
  const observedDarwin = /^darwin:([1-9]\d*):(\d+)$/.exec(observed);
  return recordedDarwin !== null && observedDarwin !== null && recordedDarwin[1] === observedDarwin[1] && (recordedDarwin[2] === "0" || observedDarwin[2] === "0");
}
function isProcessIdentityDead(record, timeoutMs) {
  if (!Number.isSafeInteger(record.pid) || record.pid < 1 || !isValidProcessStartIdentity(record.process_started_at)) return false;
  try {
    process.kill(record.pid, 0);
  } catch (error) {
    return error.code === "ESRCH";
  }
  const observed = currentProcessStartIdentity(record.pid, timeoutMs);
  return isValidProcessStartIdentity(observed) && !processStartIdentitiesMayMatch(record.process_started_at, observed);
}
var import_fs10, import_node_child_process;
var init_team_owner_epoch = __esm({
  "src/team/team-owner-epoch.ts"() {
    "use strict";
    import_fs10 = require("fs");
    import_node_child_process = require("node:child_process");
    init_native_contained_fs();
    init_state_paths();
  }
});

// src/team/process-identity-lock.ts
function readLock(path7) {
  try {
    const record = JSON.parse((0, import_node_fs3.readFileSync)(path7, "utf8"));
    return record.schema_version === 1 && Number.isSafeInteger(record.pid) && record.pid > 0 && isValidProcessStartIdentity(record.process_started_at) && typeof record.nonce === "string" && record.nonce.length > 0 ? record : null;
  } catch {
    return null;
  }
}
async function withProcessIdentityFileLock(lockPath, fn, timeoutMs = 1e4, probeTimeoutMs) {
  const reclaimPath = `${lockPath}.reclaim`;
  (0, import_node_fs3.mkdirSync)((0, import_node_path4.dirname)(lockPath), { recursive: true, mode: 448 });
  const processStartedAt = currentProcessStartIdentity(process.pid, probeTimeoutMs);
  if (!processStartedAt) throw new Error("process_start_identity_unavailable");
  const owner = {
    schema_version: 1,
    pid: process.pid,
    process_started_at: processStartedAt,
    nonce: (0, import_node_crypto2.randomUUID)(),
    created_at: (/* @__PURE__ */ new Date()).toISOString()
  };
  const tempPath = `${lockPath}.${owner.nonce}.tmp`;
  (0, import_node_fs3.writeFileSync)(tempPath, JSON.stringify(owner), { encoding: "utf8", mode: 384, flush: true });
  const deadline = Date.now() + timeoutMs;
  let acquired = false;
  try {
    while (!acquired) {
      const reclaimer = readLock(reclaimPath);
      if (reclaimer) {
        if (isProcessIdentityDead(reclaimer, probeTimeoutMs)) {
          try {
            (0, import_node_fs3.unlinkSync)(reclaimPath);
          } catch {
          }
          continue;
        }
        if (Date.now() >= deadline) throw new Error("process_identity_lock_timeout");
        await new Promise((resolve11) => setTimeout(resolve11, 25));
        continue;
      }
      try {
        (0, import_node_fs3.linkSync)(tempPath, lockPath);
        acquired = true;
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        const existing = readLock(lockPath);
        if (existing && isProcessIdentityDead(existing, probeTimeoutMs)) {
          try {
            (0, import_node_fs3.linkSync)(tempPath, reclaimPath);
            try {
              const current = readLock(lockPath);
              if (current?.nonce === existing.nonce && isProcessIdentityDead(current, probeTimeoutMs)) (0, import_node_fs3.unlinkSync)(lockPath);
            } finally {
              if (readLock(reclaimPath)?.nonce === owner.nonce) (0, import_node_fs3.unlinkSync)(reclaimPath);
            }
            continue;
          } catch (reclaimError) {
            if (reclaimError.code !== "EEXIST" && reclaimError.code !== "ENOENT") throw reclaimError;
          }
        }
        if (Date.now() >= deadline) throw new Error("process_identity_lock_timeout");
        await new Promise((resolve11) => setTimeout(resolve11, 25));
      }
    }
    return await fn();
  } finally {
    try {
      (0, import_node_fs3.unlinkSync)(tempPath);
    } catch {
    }
    if (acquired && readLock(lockPath)?.nonce === owner.nonce) {
      try {
        (0, import_node_fs3.unlinkSync)(lockPath);
      } catch {
      }
    }
    if (readLock(reclaimPath)?.nonce === owner.nonce) {
      try {
        (0, import_node_fs3.unlinkSync)(reclaimPath);
      } catch {
      }
    }
  }
}
var import_node_fs3, import_node_path4, import_node_crypto2;
var init_process_identity_lock = __esm({
  "src/team/process-identity-lock.ts"() {
    "use strict";
    import_node_fs3 = require("node:fs");
    import_node_path4 = require("node:path");
    import_node_crypto2 = require("node:crypto");
    init_team_owner_epoch();
  }
});

// src/tools/lsp/daemon/server.ts
async function waitForPendingShutdowns(socketPath) {
  const key = path5.resolve(socketPath);
  for (; ; ) {
    const pending = pendingShutdowns.get(key);
    if (!pending || pending.size === 0) return;
    await Promise.allSettled([...pending]);
  }
}
function errorMessage2(error) {
  try {
    const message = error instanceof Error ? error.message : error;
    return typeof message === "string" ? message : String(message);
  } catch {
    return "Unknown error";
  }
}
function socketAnswers(socketPath) {
  return new Promise((resolve11, reject) => {
    const probe = net2.createConnection({ path: socketPath });
    probe.once("connect", () => {
      probe.destroy();
      resolve11(true);
    });
    probe.once("error", (error) => {
      const code = error.code;
      if (code === "ENOENT" || code === "ECONNREFUSED") resolve11(false);
      else reject(error);
    });
  });
}
function probeRecordedSocket(socketPath) {
  return new Promise((resolve11) => {
    const probe = net2.createConnection({ path: socketPath });
    probe.once("connect", () => {
      probe.destroy();
      resolve11("live");
    });
    probe.once("error", (error) => {
      const code = error.code;
      probe.destroy();
      resolve11(code === "ECONNREFUSED" ? "stale" : "unknown");
    });
  });
}
function entryExists(entryPath) {
  try {
    fs3.lstatSync(entryPath);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}
function stagingSocketPath(socketPath) {
  const dir = path5.dirname(socketPath);
  const base = path5.basename(socketPath);
  const length = Math.max(1, Math.min(13, base.length));
  for (let attempt = 0; attempt < 8; attempt++) {
    let name;
    if (length === 1) {
      const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
      name = alphabet[(0, import_crypto2.randomBytes)(1)[0] % alphabet.length];
    } else {
      name = `.${(0, import_crypto2.randomBytes)(8).toString("hex").slice(0, length - 1)}`;
    }
    if (name === base) continue;
    const candidate = path5.join(dir, name);
    if (!entryExists(candidate)) return candidate;
  }
  throw new Error(`cannot choose a staging socket path for ${socketPath}`);
}
function stagingBindPath(stagingPath) {
  if (path5.isAbsolute(stagingPath) || path5.dirname(stagingPath) !== ".") return stagingPath;
  if (!Number.isFinite(Number(stagingPath))) return stagingPath;
  return `.${path5.sep}${stagingPath}`;
}
function lstatIfExists(entryPath) {
  try {
    return fs3.lstatSync(entryPath);
  } catch (error) {
    if (error.code === "ENOENT") return void 0;
    throw error;
  }
}
function lstatIdentity(entryPath) {
  const stat = fs3.lstatSync(entryPath);
  return { dev: stat.dev, ino: stat.ino };
}
function removeOwnedEntry(entryPath, identity) {
  if (!entryPath || !identity) return;
  let stat;
  try {
    stat = fs3.lstatSync(entryPath);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  if (stat.dev === identity.dev && stat.ino === identity.ino) fs3.rmSync(entryPath, { force: true });
}
function startupLockPath(socketPath) {
  let canonicalDirectory;
  try {
    canonicalDirectory = fs3.realpathSync(path5.resolve(path5.dirname(socketPath)));
  } catch {
    return void 0;
  }
  const digest = (0, import_crypto2.createHash)("sha256").update(canonicalDirectory).digest("hex");
  return path5.join(canonicalDirectory, `.omc-lsp-start-${digest}`);
}
function ownsPidFile(pidPath) {
  try {
    return JSON.parse(fs3.readFileSync(pidPath, "utf8")).pid === process.pid;
  } catch {
    return false;
  }
}
function readStagingRecord(value) {
  if (typeof value !== "object" || value === null) return void 0;
  const record = value;
  if (typeof record.path !== "string") return void 0;
  if (typeof record.dev === "number" && typeof record.ino === "number") {
    return { path: record.path, dev: record.dev, ino: record.ino };
  }
  return { path: record.path };
}
function readPidRecord(pidPath) {
  try {
    const value = JSON.parse(fs3.readFileSync(pidPath, "utf8"));
    if (typeof value.pid !== "number") return null;
    return {
      pid: value.pid,
      startTime: typeof value.startTime === "number" ? value.startTime : void 0,
      protocol: typeof value.protocol === "number" ? value.protocol : void 0,
      socketPath: typeof value.socketPath === "string" ? value.socketPath : void 0,
      staging: readStagingRecord(value.staging),
      retained: Array.isArray(value.retained) ? value.retained.map(readStagingRecord).filter((entry) => entry !== void 0) : void 0,
      failed: value.failed === true ? true : void 0
    };
  } catch {
    return null;
  }
}
function writePidRecord(pidPath, record) {
  const tempPath = `${pidPath}.${process.pid}.tmp`;
  try {
    fs3.writeFileSync(tempPath, JSON.stringify(record), { mode: 384 });
    fs3.renameSync(tempPath, pidPath);
  } catch (error) {
    fs3.rmSync(tempPath, { force: true });
    throw error;
  }
}
async function reclaimStaleStaging(stale) {
  const candidates = [stale?.staging, ...stale?.retained ?? []].filter(
    (entry) => entry !== void 0
  );
  const unresolved = [];
  for (const candidate of candidates) {
    try {
      const stat = fs3.lstatSync(candidate.path);
      if (!stat.isSocket()) continue;
      if (typeof candidate.dev === "number" && typeof candidate.ino === "number") {
        if (stat.dev === candidate.dev && stat.ino === candidate.ino) fs3.rmSync(candidate.path, { force: true });
        continue;
      }
      const outcome = await probeRecordedSocket(candidate.path);
      if (outcome === "stale") fs3.rmSync(candidate.path, { force: true });
      else if (outcome === "unknown") unresolved.push(candidate);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return unresolved;
}
function withPidClaimLock(pidPath, run) {
  return withProcessIdentityFileLock(`${pidPath}.claim`, run);
}
async function claimPidFile(pidPath, record) {
  const content = JSON.stringify(record);
  return withPidClaimLock(pidPath, async () => {
    try {
      fs3.writeFileSync(pidPath, content, { mode: 384, flag: "wx" });
      return null;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    const stale = readPidRecord(pidPath);
    if (stale && !stale.failed && await isProcessAlive(stale.pid, stale.startTime)) {
      throw new Error(`an LSP daemon is already running as pid ${stale.pid}`);
    }
    const inherited = stale && (stale.staging || stale.retained) ? { ...record, staging: stale.staging, retained: stale.retained } : record;
    writePidRecord(pidPath, inherited);
    return stale;
  });
}
function encodeErrorReply(id, error) {
  const line = encodeMessage({ id, error });
  if (line.length - 1 <= LSP_DAEMON_MAX_LINE_LENGTH) return line;
  return encodeMessage({ id, error: `LSP tool reply exceeds ${LSP_DAEMON_MAX_LINE_LENGTH} characters` });
}
function encodeCallReply(id, outcome) {
  if ("result" in outcome && outcome.result === void 0) {
    return encodeErrorReply(id, "LSP tool returned no result");
  }
  try {
    const line = JSON.stringify({ id, ...outcome });
    if (line.length > LSP_DAEMON_MAX_LINE_LENGTH) {
      return encodeErrorReply(id, `LSP tool reply exceeds ${LSP_DAEMON_MAX_LINE_LENGTH} characters`);
    }
    if ("result" in outcome && !("result" in JSON.parse(line))) {
      throw new Error("the result is not JSON-serializable");
    }
    return line + "\n";
  } catch (error) {
    return encodeErrorReply(id, `LSP tool result cannot be encoded: ${errorMessage2(error)}`);
  }
}
async function startLspDaemonServer(options) {
  await waitForPendingShutdowns(options.socketPath);
  const tools = new Map(options.tools.map((tool) => [tool.name, tool]));
  const sockets = /* @__PURE__ */ new Set();
  const leases = /* @__PURE__ */ new Set();
  let idleTimer;
  let stopRetryTimer;
  let stopped = false;
  let closePromise;
  let exitNotified = false;
  let filesRemoved = false;
  const clearIdle = () => {
    if (idleTimer !== void 0) {
      clearTimeout(idleTimer);
      idleTimer = void 0;
    }
  };
  const scheduleIdle = () => {
    clearIdle();
    if (stopped) return;
    idleTimer = setTimeout(() => {
      idleTimer = void 0;
      stop();
    }, LSP_DAEMON_IDLE_MS);
  };
  const serveConnection = (socket) => {
    if (stopped) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    const reader = new LineReader();
    const inFlight = /* @__PURE__ */ new Map();
    const reply = (response) => {
      if (!socket.destroyed) socket.write(encodeMessage(response));
    };
    const finish = (id, token, outcome) => {
      if (inFlight.get(id) !== token) return;
      inFlight.delete(id);
      if (!socket.destroyed) socket.write(encodeCallReply(id, outcome));
    };
    const handle = (line) => {
      const request = parseRequest(line);
      if (!request) {
        socket.destroy();
        return;
      }
      if (request.method === "attach") {
        leases.add(socket);
        clearIdle();
        reply({ id: request.id, result: { pid: process.pid, protocol: LSP_DAEMON_PROTOCOL_VERSION } });
        return;
      }
      if (request.method === "cancel") {
        inFlight.delete(request.id);
        return;
      }
      if (!leases.has(socket)) {
        reply({ id: request.id, error: "attach before calling a tool" });
        return;
      }
      const tool = tools.get(request.tool);
      if (!tool) {
        reply({ id: request.id, error: `Unknown LSP tool: ${request.tool}` });
        return;
      }
      const token = Symbol(request.id);
      inFlight.set(request.id, token);
      Promise.resolve().then(() => tool.handler(request.args, request.context)).then(
        (result) => finish(request.id, token, { result }),
        (error) => finish(request.id, token, { error: errorMessage2(error) })
      );
    };
    socket.on("data", (chunk) => {
      let lines;
      try {
        lines = reader.push(chunk);
      } catch {
        socket.destroy();
        return;
      }
      for (const line of lines) {
        if (socket.destroyed) break;
        handle(line);
      }
    });
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      sockets.delete(socket);
      inFlight.clear();
      if (leases.delete(socket) && leases.size === 0) scheduleIdle();
    });
  };
  fs3.mkdirSync(path5.dirname(options.pidPath), { recursive: true, mode: 448 });
  const startTime = await getCurrentProcessStartTime();
  const pidRecord = { pid: process.pid, startTime, protocol: LSP_DAEMON_PROTOCOL_VERSION, socketPath: options.socketPath };
  const stalePid = await claimPidFile(options.pidPath, pidRecord);
  const server = net2.createServer(serveConnection);
  const listen = (listenPath) => new Promise((resolve11, reject) => {
    server.once("error", reject);
    server.listen(listenPath, () => {
      server.removeListener("error", reject);
      resolve11();
    });
  });
  let stagedRecordPath;
  let listenerIdentity;
  let reclaimedStale = false;
  const startUnix = async () => {
    const unresolvedStaging = await reclaimStaleStaging(stalePid);
    reclaimedStale = true;
    if (await socketAnswers(options.socketPath)) {
      throw new Error(`an LSP daemon already answers at ${options.socketPath}`);
    }
    const endpoint = lstatIfExists(options.socketPath);
    if (endpoint && !endpoint.isSocket()) {
      throw new Error(`refusing to replace a non-socket entry at ${options.socketPath}`);
    }
    fs3.rmSync(options.socketPath, { force: true });
    const stagingPath = stagingSocketPath(options.socketPath);
    const stagingRecordPath = path5.resolve(stagingPath);
    stagedRecordPath = stagingRecordPath;
    pidRecord.retained = unresolvedStaging.length > 0 ? unresolvedStaging : void 0;
    pidRecord.staging = { path: stagingRecordPath };
    writePidRecord(options.pidPath, pidRecord);
    await listen(stagingBindPath(stagingPath));
    const identity = lstatIdentity(stagingPath);
    listenerIdentity = identity;
    pidRecord.staging = { path: stagingRecordPath, dev: identity.dev, ino: identity.ino };
    writePidRecord(options.pidPath, pidRecord);
    server.on("error", (error) => console.error(`LSP daemon server error: ${error.message}`));
    fs3.chmodSync(stagingPath, 384);
    fs3.linkSync(stagingPath, options.socketPath);
  };
  try {
    if (process.platform === "win32") {
      await listen(options.socketPath);
      server.on("error", (error) => console.error(`LSP daemon server error: ${error.message}`));
    } else {
      const lockPath = startupLockPath(options.socketPath);
      if (lockPath) await withProcessIdentityFileLock(lockPath, startUnix);
      else await startUnix();
    }
  } catch (error) {
    const wasListening = server.listening;
    let rollbackCleanupFailed = false;
    if (wasListening) {
      await new Promise((resolve11) => server.close(() => resolve11()));
      try {
        removeOwnedEntry(stagedRecordPath, listenerIdentity);
      } catch {
        rollbackCleanupFailed = true;
      }
    }
    if (ownsPidFile(options.pidPath)) {
      if (rollbackCleanupFailed) writePidRecord(options.pidPath, { ...pidRecord, failed: true });
      else if (!reclaimedStale && stalePid?.staging) writePidRecord(options.pidPath, stalePid);
      else fs3.rmSync(options.pidPath, { force: true });
    }
    throw error;
  }
  const clearStopRetry = () => {
    if (stopRetryTimer !== void 0) {
      clearTimeout(stopRetryTimer);
      stopRetryTimer = void 0;
    }
  };
  const scheduleStopRetry = () => {
    if (stopRetryTimer === void 0) {
      stopRetryTimer = setTimeout(() => {
        stopRetryTimer = void 0;
        stop();
      }, LSP_DAEMON_STOP_RETRY_MS);
    }
  };
  const teardown = async () => {
    clearIdle();
    for (const socket of sockets) socket.destroy();
    const closeAndRemove = async () => {
      await new Promise((resolve11) => server.close(() => resolve11()));
      if (!filesRemoved) {
        if (ownsPidFile(options.pidPath)) {
          if (process.platform !== "win32") {
            removeOwnedEntry(stagedRecordPath, listenerIdentity);
            removeOwnedEntry(options.socketPath, listenerIdentity);
          }
          fs3.rmSync(options.pidPath, { force: true });
        }
        filesRemoved = true;
      }
    };
    if (process.platform === "win32") {
      await closeAndRemove();
    } else {
      const lockPath = startupLockPath(options.socketPath);
      if (lockPath) await withProcessIdentityFileLock(lockPath, closeAndRemove);
      else await closeAndRemove();
    }
    clearStopRetry();
    if (!exitNotified) {
      exitNotified = true;
      await options.onExit?.();
    }
  };
  const close = () => {
    if (!closePromise) {
      stopped = true;
      const key = path5.resolve(options.socketPath);
      const attempt = teardown();
      let pending = pendingShutdowns.get(key);
      if (!pending) {
        pending = /* @__PURE__ */ new Set();
        pendingShutdowns.set(key, pending);
      }
      pending.add(attempt);
      const remove = () => {
        pending.delete(attempt);
        if (pending.size === 0) pendingShutdowns.delete(key);
      };
      attempt.then(remove, remove);
      closePromise = attempt.catch((error) => {
        closePromise = void 0;
        scheduleStopRetry();
        throw error;
      });
    }
    return closePromise;
  };
  const stop = () => {
    close().catch((error) => console.error(`LSP daemon stop failed: ${errorMessage2(error)}`));
  };
  scheduleIdle();
  return { leaseCount: () => leases.size, close };
}
var fs3, net2, path5, import_crypto2, LSP_DAEMON_IDLE_MS, LSP_DAEMON_STOP_RETRY_MS, pendingShutdowns;
var init_server = __esm({
  "src/tools/lsp/daemon/server.ts"() {
    "use strict";
    fs3 = __toESM(require("fs"), 1);
    net2 = __toESM(require("net"), 1);
    path5 = __toESM(require("path"), 1);
    import_crypto2 = require("crypto");
    init_session_lock();
    init_process_identity_lock();
    init_protocol();
    LSP_DAEMON_IDLE_MS = 30 * 60 * 1e3;
    LSP_DAEMON_STOP_RETRY_MS = 1e3;
    pendingShutdowns = /* @__PURE__ */ new Map();
  }
});

// src/tools/lsp/daemon/ensure.ts
var ensure_exports = {};
__export(ensure_exports, {
  SharedLspDaemon: () => SharedLspDaemon,
  assertSocketOwner: () => assertSocketOwner,
  callLspDaemon: () => callLspDaemon,
  closeLspDaemonConnection: () => closeLspDaemonConnection,
  ensureLspDaemonConnection: () => ensureLspDaemonConnection,
  newPipeName: () => newPipeName,
  readLspDaemonStatus: () => readLspDaemonStatus,
  resolveDaemonEntry: () => resolveDaemonEntry,
  resolveLspDaemonPaths: () => resolveLspDaemonPaths
});
function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}
function ownerOf() {
  const uid = process.getuid?.();
  return uid !== void 0 ? String(uid) : os3.userInfo().username;
}
function normalizeLspDaemonPathEnv(pathEnv) {
  if (process.platform === "win32") return pathEnv;
  const cwd = process.cwd();
  return pathEnv.split(path6.delimiter).map((entry) => {
    if (entry === "") return cwd;
    return path6.isAbsolute(entry) ? entry : path6.resolve(cwd, entry);
  }).join(path6.delimiter);
}
function resolveLspDaemonPaths() {
  const executableEnvKeys = /* @__PURE__ */ new Set(["PATH", "PATHEXT", "COMSPEC"]);
  const settings = Object.keys(process.env).filter((key) => key.startsWith("OMC_LSP_") || key.startsWith("OMC_DEVCONTAINER") || key === "OMC_PYTHON_LSP" || executableEnvKeys.has(key.toUpperCase())).sort().map((key) => {
    const value = process.env[key] ?? "";
    return `${key}=${key.toUpperCase() === "PATH" ? normalizeLspDaemonPathEnv(value) : value}`;
  });
  const owner = ownerOf();
  const safeOwner = owner.replace(/[^A-Za-z0-9_.-]/g, "_");
  const runtimeDir = getRuntimeDir();
  const hash = (0, import_crypto3.createHash)("sha256").update(JSON.stringify([owner, runtimeDir, settings])).digest("hex").slice(0, 8);
  let dir = path6.join(runtimeDir, `lsp-daemon-${safeOwner}`, `v${LSP_DAEMON_PROTOCOL_VERSION}`);
  const socketPath = () => path6.join(dir, `${hash}.sock`);
  if (process.platform !== "win32" && Buffer.byteLength(socketPath(), "utf8") > MAX_UNIX_SOCKET_PATH_BYTES) {
    dir = path6.join("/tmp", `omc-${safeOwner}`, "lsp", `v${LSP_DAEMON_PROTOCOL_VERSION}`);
  }
  return { dir, socketPath: socketPath(), pidPath: path6.join(dir, `${hash}.pid`) };
}
function newPipeName() {
  return `\\\\.\\pipe\\omc-lsp-daemon-${(0, import_crypto3.randomBytes)(16).toString("hex")}`;
}
function assertSocketOwner(socketPath, stat = (target) => fs4.lstatSync(target)) {
  if (process.platform === "win32") return;
  const owner = stat(socketPath).uid;
  const uid = process.getuid?.();
  if (uid !== void 0 && owner !== uid) {
    throw new Error(`LSP daemon socket ${socketPath} belongs to uid ${owner}, not ${uid}; refusing to connect`);
  }
}
function ensurePrivateDir2(dir) {
  fs4.mkdirSync(dir, { recursive: true, mode: 448 });
  if (process.platform === "win32") return;
  const stat = fs4.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.()) {
    throw new Error(`LSP daemon directory ${dir} is not a real directory owned by this user`);
  }
  fs4.chmodSync(dir, 448);
}
async function tryAttach(endpoint, checkSocketOwner, pipe) {
  if (!pipe && fs4.existsSync(endpoint)) checkSocketOwner(endpoint);
  try {
    return await LspDaemonConnection.attach(endpoint);
  } catch (error) {
    if (error instanceof LspDaemonUnavailableError) return null;
    throw error;
  }
}
async function removeStaleDaemon(paths, pipe) {
  await withPidClaimLock(paths.pidPath, async () => {
    const record = readPidRecord(paths.pidPath);
    if (record && !record.failed && await isProcessAlive(record.pid, record.startTime)) {
      throw new LspDaemonUnavailableError(`LSP daemon pid ${record.pid} is alive but its socket does not answer`);
    }
    if (!pipe) fs4.rmSync(paths.socketPath, { force: true });
    if (!record?.staging && !record?.retained) fs4.rmSync(paths.pidPath, { force: true });
  });
}
function spawnDetachedDaemon(entryPath, endpoint, pidPath) {
  const env = { ...process.env, PATH: normalizeLspDaemonPathEnv(process.env.PATH ?? "") };
  const child = childProcess.spawn(
    process.execPath,
    [entryPath, "--socket", endpoint, "--pid", pidPath],
    { detached: true, stdio: "ignore", windowsHide: true, env }
  );
  child.on("error", () => void 0);
  child.unref();
}
async function waitForDaemon(endpoint, pidPath, checkSocketOwner, pipe) {
  const deadline = Date.now() + START_TIMEOUT_MS;
  for (; ; ) {
    const endpoints = pipe ? [readPidRecord(pidPath)?.socketPath, endpoint] : [endpoint];
    for (const candidate of new Set(endpoints)) {
      if (!candidate) continue;
      const connection = await tryAttach(candidate, checkSocketOwner, pipe);
      if (connection) return connection;
    }
    if (Date.now() >= deadline) {
      throw new LspDaemonUnavailableError(`LSP daemon did not accept connections within ${START_TIMEOUT_MS} ms`);
    }
    await new Promise((resolve11) => setTimeout(resolve11, START_POLL_MS));
  }
}
async function ensureLspDaemonConnection(options) {
  try {
    return await attachOrStart(options);
  } catch (error) {
    if (error instanceof LspDaemonUnavailableError) throw error;
    throw new LspDaemonUnavailableError(messageOf(error));
  }
}
async function attachOrStart(options) {
  const { paths } = options;
  const nextPipeName = options.nextPipeName ?? (process.platform === "win32" ? newPipeName : void 0);
  const pipe = nextPipeName !== void 0;
  const checkSocketOwner = options.checkSocketOwner ?? ((socketPath) => assertSocketOwner(socketPath));
  if (!fs4.existsSync(options.entryPath)) {
    throw new LspDaemonUnavailableError(`LSP daemon bundle not found at ${options.entryPath}; run npm run build`);
  }
  const attachRunning = async () => {
    const endpoint = pipe ? readPidRecord(paths.pidPath)?.socketPath : paths.socketPath;
    return endpoint ? tryAttach(endpoint, checkSocketOwner, pipe) : null;
  };
  const attached = await attachRunning();
  if (attached) return attached;
  const lock = new SessionLock(`lsp-daemon-${path6.basename(paths.socketPath)}`);
  try {
    await lock.acquire(LOCK_TIMEOUT_MS);
  } catch (error) {
    throw new LspDaemonUnavailableError(`cannot take the LSP daemon start lock: ${messageOf(error)}`);
  }
  try {
    const raced = await attachRunning();
    if (raced) return raced;
    await removeStaleDaemon(paths, pipe);
    ensurePrivateDir2(paths.dir);
    const endpoint = nextPipeName ? nextPipeName() : paths.socketPath;
    (options.spawnDaemon ?? ((started) => spawnDetachedDaemon(options.entryPath, started, paths.pidPath)))(endpoint);
    return await waitForDaemon(endpoint, paths.pidPath, checkSocketOwner, pipe);
  } finally {
    await lock.release();
  }
}
function resolveDaemonEntry(moduleDir = path6.dirname((0, import_url5.fileURLToPath)(importMetaUrl))) {
  const candidates = [
    path6.join(moduleDir, "lsp-daemon.cjs"),
    path6.resolve(moduleDir, "..", "..", "..", "..", "bridge", "lsp-daemon.cjs")
  ];
  return candidates.find((candidate) => fs4.existsSync(candidate)) ?? candidates[1];
}
function callLspDaemon(tool, args, context, timeoutMs) {
  if (!isLspDaemonEnabled()) {
    return Promise.reject(new LspDaemonUnavailableError("the shared LSP daemon is off: OMC_LSP_DAEMON is not 1"));
  }
  return sharedDaemon.call(tool, args, context, timeoutMs);
}
function closeLspDaemonConnection() {
  return sharedDaemon.close();
}
async function readLspDaemonStatus(paths) {
  const record = readPidRecord(paths.pidPath);
  let connection = null;
  try {
    connection = await tryAttach(
      record?.socketPath ?? paths.socketPath,
      (socketPath) => assertSocketOwner(socketPath),
      process.platform === "win32"
    );
  } catch {
    connection = null;
  }
  const pidAlive = record ? await isProcessAlive(record.pid, record.startTime) : false;
  const status = {
    reachable: connection !== null,
    pid: connection?.pid ?? record?.pid ?? null,
    pidAlive
  };
  connection?.close();
  return status;
}
var childProcess, import_crypto3, fs4, os3, path6, import_url5, LOCK_TIMEOUT_MS, START_TIMEOUT_MS, START_POLL_MS, MAX_UNIX_SOCKET_PATH_BYTES, RETRY_AFTER_FAILURE_MS, SharedLspDaemon, sharedDaemon;
var init_ensure = __esm({
  "src/tools/lsp/daemon/ensure.ts"() {
    "use strict";
    childProcess = __toESM(require("child_process"), 1);
    import_crypto3 = require("crypto");
    fs4 = __toESM(require("fs"), 1);
    os3 = __toESM(require("os"), 1);
    path6 = __toESM(require("path"), 1);
    import_url5 = require("url");
    init_paths();
    init_session_lock();
    init_client();
    init_protocol();
    init_server();
    LOCK_TIMEOUT_MS = 1e4;
    START_TIMEOUT_MS = 5e3;
    START_POLL_MS = 50;
    MAX_UNIX_SOCKET_PATH_BYTES = 100;
    RETRY_AFTER_FAILURE_MS = 6e4;
    SharedLspDaemon = class {
      constructor(options, now = Date.now) {
        this.options = options;
        this.now = now;
      }
      sharedConnection = null;
      connecting = null;
      // Bumped whenever close() supersedes in-flight starts, so an old start cannot publish a connection over a newer one.
      generation = 0;
      // The last failed start, and the time before which the daemon is not tried again.
      failure = null;
      retryAt = 0;
      connect() {
        if (this.sharedConnection && !this.sharedConnection.isClosed) return Promise.resolve(this.sharedConnection);
        if (this.failure && this.now() < this.retryAt) return Promise.reject(this.failure);
        if (this.connecting) return this.connecting;
        const generation = this.generation;
        const attempt = this.open(generation);
        this.connecting = attempt;
        const clear = () => {
          if (this.connecting === attempt) this.connecting = null;
        };
        void attempt.then(clear, clear);
        return attempt;
      }
      async open(generation) {
        try {
          const connection = await ensureLspDaemonConnection(this.options());
          if (generation !== this.generation) {
            connection.close();
            throw new LspDaemonUnavailableError("LSP daemon start was superseded by close");
          }
          this.sharedConnection = connection;
          this.failure = null;
          return connection;
        } catch (error) {
          const unavailable = error instanceof LspDaemonUnavailableError ? error : new LspDaemonUnavailableError(messageOf(error));
          if (generation === this.generation) {
            this.failure = unavailable;
            this.retryAt = this.now() + RETRY_AFTER_FAILURE_MS;
          }
          throw unavailable;
        }
      }
      /** Runs one LSP tool on the daemon. Throws LspDaemonUnavailableError when the daemon cannot be used. */
      async call(tool, args, context, timeoutMs) {
        const connection = await this.connect();
        return connection.call(tool, args, { context, timeoutMs });
      }
      /** Detaches this process from the daemon. The daemon stops once its last lease is gone. */
      async close() {
        this.generation += 1;
        const pending = this.connecting;
        this.connecting = null;
        const connection = this.sharedConnection;
        this.sharedConnection = null;
        connection?.close();
        if (pending) {
          const late2 = await pending.catch(() => null);
          late2?.close();
        }
      }
    };
    sharedDaemon = new SharedLspDaemon(() => ({ paths: resolveLspDaemonPaths(), entryPath: resolveDaemonEntry() }));
  }
});

// src/utils/windows-search.ts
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

// src/tools/lsp/client.ts
var import_async_hooks = require("async_hooks");
var import_child_process4 = require("child_process");
var import_fs4 = require("fs");
var import_path4 = require("path");
var import_url2 = require("url");

// src/tools/lsp/devcontainer.ts
var import_child_process = require("child_process");
var import_fs = require("fs");
var import_path = require("path");
var import_path2 = require("path");
var import_url = require("url");

// scripts/lib/utf8-bom.mjs
function stripLeadingUtf8Bom(content) {
  return content.startsWith("\uFEFF") ? content.slice(1) : content;
}

// src/utils/jsonc.ts
function parseJsonc(content) {
  const cleaned = stripJsoncComments(content);
  return JSON.parse(cleaned);
}
function stripJsoncComments(content) {
  return stripTrailingCommas(stripComments(stripLeadingUtf8Bom(content)));
}
function stripComments(content) {
  let result = "";
  let i = 0;
  while (i < content.length) {
    if (content[i] === "/" && content[i + 1] === "/") {
      while (i < content.length && content[i] !== "\n") {
        i++;
      }
      continue;
    }
    if (content[i] === "/" && content[i + 1] === "*") {
      i += 2;
      while (i < content.length && !(content[i] === "*" && content[i + 1] === "/")) {
        i++;
      }
      if (i >= content.length) throw new SyntaxError("Unterminated JSONC block comment");
      i += 2;
      result += " ";
      continue;
    }
    if (content[i] === '"') {
      result += content[i];
      i++;
      while (i < content.length && content[i] !== '"') {
        if (content[i] === "\\") {
          result += content[i];
          i++;
          if (i < content.length) {
            result += content[i];
            i++;
          }
          continue;
        }
        result += content[i];
        i++;
      }
      if (i < content.length) {
        result += content[i];
        i++;
      }
      continue;
    }
    result += content[i];
    i++;
  }
  return result;
}
function stripTrailingCommas(content) {
  let result = "";
  let i = 0;
  while (i < content.length) {
    if (content[i] === '"') {
      result += content[i];
      i++;
      while (i < content.length && content[i] !== '"') {
        if (content[i] === "\\") {
          result += content[i];
          i++;
          if (i < content.length) {
            result += content[i];
            i++;
          }
          continue;
        }
        result += content[i];
        i++;
      }
      if (i < content.length) {
        result += content[i];
        i++;
      }
      continue;
    }
    if (content[i] === ",") {
      let j = i + 1;
      while (j < content.length && /\s/.test(content[j])) {
        j++;
      }
      if (content[j] === "}" || content[j] === "]") {
        i++;
        continue;
      }
    }
    result += content[i];
    i++;
  }
  return result;
}

// src/tools/lsp/devcontainer.ts
var DEVCONTAINER_PRIMARY_CONFIG_PATH = [".devcontainer", "devcontainer.json"];
var DEVCONTAINER_DOTFILE_NAME = ".devcontainer.json";
var DEVCONTAINER_CONFIG_DIR = ".devcontainer";
var DEVCONTAINER_LOCAL_FOLDER_LABELS = [
  "devcontainer.local_folder",
  "vsch.local.folder"
];
var DEVCONTAINER_CONFIG_FILE_LABELS = [
  "devcontainer.config_file",
  "vsch.config.file"
];
var DEVCONTAINER_DOCKER_TIMEOUT_MS = 5e3;
var DEVCONTAINER_DOCKER_INSPECT_CONCURRENCY = 4;
async function resolveDevContainerContext(workspaceRoot) {
  const hostWorkspaceRoot = (0, import_path.resolve)(workspaceRoot);
  const configFilePath = resolveDevContainerConfigPath(hostWorkspaceRoot);
  const config = readDevContainerConfig(configFilePath);
  const overrideContainerId = process.env.OMC_LSP_CONTAINER_ID?.trim();
  if (overrideContainerId) {
    return buildContextFromContainer(overrideContainerId, hostWorkspaceRoot, configFilePath, config);
  }
  const containerIds = await listRunningContainerIds();
  if (containerIds.length === 0) {
    return null;
  }
  let bestMatch = null;
  const inspections = await inspectContainers(containerIds);
  for (const inspect of inspections) {
    if (!inspect) {
      continue;
    }
    const score = scoreContainerMatch(inspect, hostWorkspaceRoot, configFilePath);
    if (score <= 0) {
      continue;
    }
    const context = buildContextFromInspect(inspect, hostWorkspaceRoot, configFilePath, config);
    if (!context) {
      continue;
    }
    if (!bestMatch || score > bestMatch.score) {
      bestMatch = { score, context };
    }
  }
  return bestMatch?.context ?? null;
}
function isOutsideWorkspace(relativePath) {
  return relativePath === ".." || relativePath.startsWith(`..${import_path.sep}`) || (0, import_path.isAbsolute)(relativePath);
}
function hostPathToContainerPath(filePath, context) {
  if (!context) {
    return (0, import_path.resolve)(filePath);
  }
  const resolvedPath = (0, import_path.resolve)(filePath);
  const relativePath = (0, import_path.relative)(context.hostWorkspaceRoot, resolvedPath);
  if (relativePath === "") {
    return context.containerWorkspaceRoot;
  }
  if (isOutsideWorkspace(relativePath)) {
    return resolvedPath;
  }
  const posixRelativePath = relativePath.split(import_path.sep).join("/");
  return import_path2.posix.join(context.containerWorkspaceRoot, posixRelativePath);
}
function containerPathToHostPath(filePath, context) {
  if (!context) {
    return (0, import_path.resolve)(filePath);
  }
  const normalizedContainerPath = normalizeContainerPath(filePath);
  const relativePath = import_path2.posix.relative(context.containerWorkspaceRoot, normalizedContainerPath);
  if (relativePath === "") {
    return context.hostWorkspaceRoot;
  }
  if (relativePath === ".." || relativePath.startsWith("../")) {
    return normalizedContainerPath;
  }
  return (0, import_path.resolve)(context.hostWorkspaceRoot, ...relativePath.split("/"));
}
function hostUriToContainerUri(uri, context) {
  if (!context || !uri.startsWith("file://")) {
    return uri;
  }
  return containerPathToFileUri(hostPathToContainerPath((0, import_url.fileURLToPath)(uri), context));
}
function containerUriToHostUri(uri, context) {
  if (!context || !uri.startsWith("file://")) {
    return uri;
  }
  const containerPath = containerFileUriToPath(uri);
  if (containerPath === null) {
    return uri;
  }
  const hostPath = containerPathToHostPath(containerPath, context);
  return hostPath === containerPath ? uri : (0, import_url.pathToFileURL)(hostPath).href;
}
function resolveDevContainerConfigPath(workspaceRoot) {
  let dir = workspaceRoot;
  while (true) {
    const configFilePath = resolveDevContainerConfigPathAt(dir);
    if (configFilePath) {
      return configFilePath;
    }
    const parsed = (0, import_path.parse)(dir);
    if (parsed.root === dir) {
      return void 0;
    }
    dir = (0, import_path.dirname)(dir);
  }
}
function resolveDevContainerConfigPathAt(dir) {
  const primaryConfigPath = (0, import_path.join)(dir, ...DEVCONTAINER_PRIMARY_CONFIG_PATH);
  if ((0, import_fs.existsSync)(primaryConfigPath)) {
    return primaryConfigPath;
  }
  const dotfileConfigPath = (0, import_path.join)(dir, DEVCONTAINER_DOTFILE_NAME);
  if ((0, import_fs.existsSync)(dotfileConfigPath)) {
    return dotfileConfigPath;
  }
  const devcontainerDir = (0, import_path.join)(dir, DEVCONTAINER_CONFIG_DIR);
  if (!(0, import_fs.existsSync)(devcontainerDir)) {
    return void 0;
  }
  try {
    const nestedConfigPaths = (0, import_fs.readdirSync)(devcontainerDir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => (0, import_path.join)(devcontainerDir, entry.name, "devcontainer.json")).filter(import_fs.existsSync).sort((left, right) => left.localeCompare(right));
    return nestedConfigPaths[0];
  } catch (error) {
    if (error.code === "ENOTDIR") return void 0;
    throw error;
  }
}
function deriveHostDevContainerRoot(configFilePath) {
  const resolvedConfigPath = (0, import_path.resolve)(configFilePath);
  if ((0, import_path.basename)(resolvedConfigPath) === DEVCONTAINER_DOTFILE_NAME) {
    return (0, import_path.dirname)(resolvedConfigPath);
  }
  const configParentDir = (0, import_path.dirname)(resolvedConfigPath);
  if ((0, import_path.basename)(configParentDir) === DEVCONTAINER_CONFIG_DIR) {
    return (0, import_path.dirname)(configParentDir);
  }
  const configGrandparentDir = (0, import_path.dirname)(configParentDir);
  if ((0, import_path.basename)(configGrandparentDir) === DEVCONTAINER_CONFIG_DIR) {
    return (0, import_path.dirname)(configGrandparentDir);
  }
  return (0, import_path.dirname)(configParentDir);
}
function readDevContainerConfig(configFilePath) {
  if (!configFilePath || !(0, import_fs.existsSync)(configFilePath)) {
    return null;
  }
  try {
    const parsed = parseJsonc((0, import_fs.readFileSync)(configFilePath, "utf-8"));
    return typeof parsed === "object" && parsed !== null ? parsed : null;
  } catch {
    return null;
  }
}
async function listRunningContainerIds() {
  const stdout = await runDocker(["ps", "-q"]);
  if (stdout === null) {
    return [];
  }
  return stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}
async function inspectContainers(containerIds) {
  const inspections = new Array(containerIds.length).fill(null);
  let nextIndex = 0;
  const workerCount = Math.min(DEVCONTAINER_DOCKER_INSPECT_CONCURRENCY, containerIds.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const index = nextIndex++;
      if (index >= containerIds.length) return;
      inspections[index] = await inspectContainer(containerIds[index]);
    }
  });
  await Promise.all(workers);
  return inspections;
}
async function inspectContainer(containerId) {
  const stdout = await runDocker(["inspect", containerId]);
  if (stdout === null) {
    return null;
  }
  try {
    const parsed = JSON.parse(stdout);
    const inspect = parsed[0];
    if (!inspect?.Id || inspect.State?.Running === false) {
      return null;
    }
    return inspect;
  } catch {
    return null;
  }
}
async function buildContextFromContainer(containerId, hostWorkspaceRoot, configFilePath, config) {
  const inspect = await inspectContainer(containerId);
  if (!inspect) {
    return null;
  }
  return buildContextFromInspect(inspect, hostWorkspaceRoot, configFilePath, config);
}
function buildContextFromInspect(inspect, hostWorkspaceRoot, configFilePath, config) {
  const containerWorkspaceRoot = deriveContainerWorkspaceRoot(inspect, hostWorkspaceRoot, config?.workspaceFolder);
  if (!containerWorkspaceRoot || !inspect.Id) {
    return null;
  }
  return {
    containerId: inspect.Id,
    hostWorkspaceRoot,
    containerWorkspaceRoot,
    configFilePath
  };
}
function deriveContainerWorkspaceRoot(inspect, hostWorkspaceRoot, workspaceFolder) {
  const mounts = Array.isArray(inspect.Mounts) ? inspect.Mounts : [];
  let bestMountMatch = null;
  for (const mount of mounts) {
    const source = mount.Source ? (0, import_path.resolve)(mount.Source) : "";
    const destination = mount.Destination ? normalizeContainerPath(mount.Destination) : "";
    if (!source || !destination) {
      continue;
    }
    if (source === hostWorkspaceRoot) {
      return destination;
    }
    const relativePath = (0, import_path.relative)(source, hostWorkspaceRoot);
    if (relativePath === "" || isOutsideWorkspace(relativePath)) {
      continue;
    }
    if (!bestMountMatch || source.length > bestMountMatch.sourceLength) {
      bestMountMatch = {
        sourceLength: source.length,
        destination: import_path2.posix.join(destination, relativePath.split(import_path.sep).join("/"))
      };
    }
  }
  if (bestMountMatch) {
    return bestMountMatch.destination;
  }
  return workspaceFolder ? normalizeContainerPath(workspaceFolder) : null;
}
function scoreContainerMatch(inspect, hostWorkspaceRoot, configFilePath) {
  const labels = inspect.Config?.Labels ?? {};
  let score = 0;
  let hasDevContainerLabelMatch = false;
  const expectedLocalFolder = configFilePath ? deriveHostDevContainerRoot(configFilePath) : (0, import_path.resolve)(hostWorkspaceRoot);
  for (const label of DEVCONTAINER_LOCAL_FOLDER_LABELS) {
    if (labels[label] && isSameHostPath(labels[label], expectedLocalFolder)) {
      score += 4;
      hasDevContainerLabelMatch = true;
    }
  }
  if (configFilePath) {
    for (const label of DEVCONTAINER_CONFIG_FILE_LABELS) {
      if (labels[label] && isSameHostPath(labels[label], configFilePath)) {
        score += 3;
        hasDevContainerLabelMatch = true;
      }
    }
  }
  const mappedWorkspaceRoot = deriveContainerWorkspaceRoot(inspect, hostWorkspaceRoot);
  if (mappedWorkspaceRoot && (Boolean(configFilePath) || hasDevContainerLabelMatch)) {
    score += 1;
  }
  return score;
}
function isSameHostPath(left, right) {
  return (0, import_path.relative)((0, import_path.resolve)(left), (0, import_path.resolve)(right)) === "";
}
function normalizeContainerPath(filePath) {
  return import_path2.posix.normalize(filePath.replace(/\\/g, "/"));
}
function containerPathToFileUri(filePath) {
  const normalizedPath = normalizeContainerPath(filePath);
  const encodedPath = normalizedPath.split("/").map((segment) => encodeURIComponent(segment)).join("/");
  return `file://${encodedPath.startsWith("/") ? encodedPath : `/${encodedPath}`}`;
}
function containerFileUriToPath(uri) {
  try {
    const { hostname: hostname2, pathname } = new URL(uri);
    return hostname2 !== "" || /%(2f|5c)/i.test(pathname) ? null : normalizeContainerPath(decodeURIComponent(pathname));
  } catch {
    return null;
  }
}
function runDocker(args) {
  return new Promise((resolve11) => {
    let settled = false;
    let child;
    const timer = {};
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer.handle) clearTimeout(timer.handle);
      resolve11(value);
    };
    try {
      child = (0, import_child_process.execFile)("docker", args, {
        encoding: "utf8",
        maxBuffer: 10 * 1024 * 1024,
        windowsHide: true
      }, (error, stdout) => {
        finish(error ? null : stdout);
      });
    } catch {
      finish(null);
      return;
    }
    if (settled) return;
    timer.handle = setTimeout(() => {
      try {
        child?.kill();
      } finally {
        finish(null);
      }
    }, DEVCONTAINER_DOCKER_TIMEOUT_MS);
    if (typeof timer.handle === "object" && "unref" in timer.handle) {
      timer.handle.unref();
    }
  });
}

// src/tools/lsp/servers.ts
var import_child_process2 = require("child_process");
var import_fs2 = require("fs");
var import_path3 = require("path");
var TYPESCRIPT_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"];
var TYPESCRIPT_CLASSIC_SERVER = {
  name: "TypeScript Language Server",
  command: "typescript-language-server",
  args: ["--stdio"],
  extensions: TYPESCRIPT_EXTENSIONS,
  installHint: "npm install -g typescript-language-server typescript"
};
function getTypeScriptNativeBin(packageRoot) {
  const packageNodeModules = (0, import_path3.dirname)(packageRoot);
  const workspaceRoot = (0, import_path3.dirname)(packageNodeModules);
  const executable = process.platform === "win32" ? "tsc.cmd" : "tsc";
  return (0, import_path3.join)(workspaceRoot, "node_modules", ".bin", executable);
}
function findTypeScriptPackageRoot(workspaceRoot) {
  let dir = (0, import_path3.resolve)(workspaceRoot);
  while (true) {
    const packageJsonPath = (0, import_path3.join)(dir, "node_modules", "typescript", "package.json");
    if ((0, import_fs2.existsSync)(packageJsonPath)) {
      return (0, import_path3.dirname)(packageJsonPath);
    }
    const parsed = (0, import_path3.parse)(dir);
    if (parsed.root === dir) {
      return null;
    }
    dir = (0, import_path3.dirname)(dir);
  }
}
function readTypeScriptMajorVersion(packageRoot) {
  try {
    const packageJson = JSON.parse((0, import_fs2.readFileSync)((0, import_path3.join)(packageRoot, "package.json"), "utf8"));
    if (typeof packageJson.version !== "string") {
      return null;
    }
    const major = Number.parseInt(packageJson.version.split(".")[0] ?? "", 10);
    return Number.isNaN(major) ? null : major;
  } catch {
    return null;
  }
}
function shouldUseNativeTypeScriptServer(packageRoot) {
  const majorVersion = readTypeScriptMajorVersion(packageRoot);
  if (majorVersion !== null && majorVersion >= 7) {
    return true;
  }
  if ((0, import_fs2.existsSync)((0, import_path3.join)(packageRoot, "lib", "getExePath.js"))) {
    return true;
  }
  return !(0, import_fs2.existsSync)((0, import_path3.join)(packageRoot, "lib", "tsserver.js"));
}
function getTypeScriptServerForWorkspace(workspaceRoot) {
  const packageRoot = findTypeScriptPackageRoot(workspaceRoot);
  if (!packageRoot || !shouldUseNativeTypeScriptServer(packageRoot)) {
    return TYPESCRIPT_CLASSIC_SERVER;
  }
  const localTsc = getTypeScriptNativeBin(packageRoot);
  if (!(0, import_fs2.existsSync)(localTsc)) {
    return TYPESCRIPT_CLASSIC_SERVER;
  }
  return {
    name: "TypeScript 7 Native Language Server (typescript-go)",
    command: localTsc,
    args: ["--lsp", "--stdio"],
    extensions: TYPESCRIPT_EXTENSIONS,
    installHint: "Install TypeScript 7 locally so node_modules/.bin/tsc is available"
  };
}
var LSP_SERVERS = {
  typescript: TYPESCRIPT_CLASSIC_SERVER,
  python: {
    name: "Python Language Server (ty)",
    command: "ty",
    args: ["server"],
    extensions: [".py", ".pyw"],
    installHint: "Install ty from https://github.com/astral-sh/ty"
  },
  rust: {
    name: "Rust Analyzer",
    command: "rust-analyzer",
    args: [],
    extensions: [".rs"],
    installHint: "rustup component add rust-analyzer"
  },
  go: {
    name: "gopls",
    command: "gopls",
    args: ["serve"],
    extensions: [".go"],
    installHint: "go install golang.org/x/tools/gopls@latest"
  },
  c: {
    name: "clangd",
    command: "clangd",
    args: [],
    extensions: [".c", ".h", ".cpp", ".cc", ".cxx", ".hpp", ".hxx"],
    installHint: "Install clangd from your package manager or LLVM"
  },
  java: {
    name: "Eclipse JDT Language Server",
    command: "jdtls",
    args: [],
    extensions: [".java"],
    installHint: "Install from https://github.com/eclipse/eclipse.jdt.ls"
  },
  json: {
    name: "JSON Language Server",
    command: "vscode-json-language-server",
    args: ["--stdio"],
    extensions: [".json", ".jsonc"],
    installHint: "npm install -g vscode-langservers-extracted"
  },
  html: {
    name: "HTML Language Server",
    command: "vscode-html-language-server",
    args: ["--stdio"],
    extensions: [".html", ".htm"],
    installHint: "npm install -g vscode-langservers-extracted"
  },
  css: {
    name: "CSS Language Server",
    command: "vscode-css-language-server",
    args: ["--stdio"],
    extensions: [".css", ".scss", ".less"],
    installHint: "npm install -g vscode-langservers-extracted"
  },
  vue: {
    name: "Vue Language Server (Volar)",
    command: "vue-language-server",
    args: ["--stdio"],
    extensions: [".vue"],
    installHint: "npm install -g @vue/language-server"
  },
  yaml: {
    name: "YAML Language Server",
    command: "yaml-language-server",
    args: ["--stdio"],
    extensions: [".yaml", ".yml"],
    installHint: "npm install -g yaml-language-server"
  },
  php: {
    name: "PHP Language Server (Intelephense)",
    command: "intelephense",
    args: ["--stdio"],
    extensions: [".php", ".phtml"],
    installHint: "npm install -g intelephense"
  },
  ruby: {
    name: "Ruby Language Server (Solargraph)",
    command: "solargraph",
    args: ["stdio"],
    extensions: [".rb", ".rake", ".gemspec", ".erb"],
    installHint: "gem install solargraph"
  },
  lua: {
    name: "Lua Language Server",
    command: "lua-language-server",
    args: [],
    extensions: [".lua"],
    installHint: "Install from https://github.com/LuaLS/lua-language-server"
  },
  kotlin: {
    name: "Kotlin Language Server",
    command: "kotlin-lsp",
    args: ["--stdio"],
    extensions: [".kt", ".kts"],
    installHint: "Install from https://github.com/Kotlin/kotlin-lsp (brew install JetBrains/utils/kotlin-lsp)",
    initializeTimeoutMs: 5 * 60 * 1e3
  },
  elixir: {
    name: "ElixirLS",
    command: "elixir-ls",
    args: [],
    extensions: [".ex", ".exs", ".heex", ".eex"],
    installHint: "Install from https://github.com/elixir-lsp/elixir-ls"
  },
  csharp: {
    name: "OmniSharp",
    command: "omnisharp",
    args: ["-lsp"],
    extensions: [".cs"],
    installHint: "dotnet tool install -g omnisharp"
  },
  dart: {
    name: "Dart Analysis Server",
    command: "dart",
    args: ["language-server", "--protocol=lsp"],
    extensions: [".dart"],
    installHint: "Install Dart SDK from https://dart.dev/get-dart or Flutter SDK from https://flutter.dev"
  },
  swift: {
    name: "SourceKit-LSP",
    command: "sourcekit-lsp",
    args: [],
    extensions: [".swift"],
    installHint: "Install Swift from https://swift.org/download or via Xcode"
  },
  verilog: {
    name: "Verible Verilog Language Server",
    command: "verible-verilog-ls",
    args: ["--rules_config_search"],
    extensions: [".v", ".vh", ".sv", ".svh"],
    installHint: "Download from https://github.com/chipsalliance/verible/releases"
  }
};
var BASEDPYRIGHT_SERVER = {
  name: "Python Language Server (basedpyright)",
  command: "basedpyright-langserver",
  args: ["--stdio"],
  extensions: [".py", ".pyw"],
  installHint: "uv tool install basedpyright"
};
function resolvePythonServer() {
  return process.env.OMC_PYTHON_LSP === "basedpyright" ? BASEDPYRIGHT_SERVER : LSP_SERVERS.python;
}
function commandExistsAsync(command) {
  if ((0, import_path3.isAbsolute)(command)) return Promise.resolve((0, import_fs2.existsSync)(command));
  const checkCommand = process.platform === "win32" ? "where" : "which";
  return new Promise((resolve11) => {
    (0, import_child_process2.execFile)(checkCommand, [command], { windowsHide: true }, (error) => resolve11(!error));
  });
}
function getServerForFile(filePath, workspaceRoot) {
  const ext = (0, import_path3.extname)(filePath).toLowerCase();
  if (TYPESCRIPT_EXTENSIONS.includes(ext) && workspaceRoot) {
    return getTypeScriptServerForWorkspace(workspaceRoot);
  }
  for (const [key, config] of Object.entries(LSP_SERVERS)) {
    if (config.extensions.includes(ext)) {
      return key === "python" ? resolvePythonServer() : config;
    }
  }
  return null;
}
async function getAllServers() {
  const configs = Object.values(LSP_SERVERS).map(
    (config) => config === LSP_SERVERS.python ? resolvePythonServer() : config
  );
  const installed = await Promise.all(configs.map((config) => commandExistsAsync(config.command)));
  return configs.map((selectedConfig, index) => ({
    ...selectedConfig,
    installed: installed[index]
  }));
}

// scripts/lib/owned-processes.mjs
var import_node_crypto = require("node:crypto");
var import_node_fs = require("node:fs");
var import_node_path2 = require("node:path");

// scripts/lib/global-state-root.mjs
var import_node_os = require("node:os");
var import_node_path = require("node:path");
function userHomeDir() {
  if (process.platform === "win32") {
    return process.env.USERPROFILE || process.env.HOME || (0, import_node_os.homedir)();
  }
  return process.env.HOME || (0, import_node_os.homedir)();
}
function stateDir() {
  if (process.platform === "win32") {
    return process.env.LOCALAPPDATA || (0, import_node_path.join)((0, import_node_os.homedir)(), "AppData", "Local");
  }
  return process.env.XDG_STATE_HOME || (0, import_node_path.join)((0, import_node_os.homedir)(), ".local", "state");
}
function getGlobalOmcStateRoot() {
  const explicitRoot = process.env.OMC_HOME?.trim();
  if (explicitRoot) {
    return (0, import_node_path.join)(explicitRoot, "state");
  }
  if (process.platform !== "win32" && process.platform !== "darwin") {
    return (0, import_node_path.join)(stateDir(), "omc");
  }
  return (0, import_node_path.join)(userHomeDir(), ".omc", "state");
}
function getGlobalOmcStatePath(...segments) {
  return (0, import_node_path.join)(getGlobalOmcStateRoot(), ...segments);
}

// scripts/lib/state-lock.mjs
var import_fs3 = require("fs");
var import_child_process3 = require("child_process");
init_regular_file();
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
  const loaded2 = require2("better-sqlite3");
  const candidate = typeof loaded2 === "function" ? loaded2 : loaded2?.default;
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
      const stat = (0, import_fs3.readFileSync)(`/proc/${pid}/stat`, "utf8");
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
      const result = (0, import_child_process3.spawnSync)("ps", ["-p", String(pid), "-o", "lstart="], {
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
      const result = (0, import_child_process3.spawnSync)("powershell", [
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

// scripts/lib/owned-processes.mjs
var REGISTRY_DIR = "processes";
var RECORD_VERSION = 1;
var UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
var FOREIGN_RETENTION_MS = 30 * 24 * 60 * 60 * 1e3;
var PID_NAMESPACE = currentPidNamespace();
function currentPidNamespace() {
  if (process.platform !== "linux") return null;
  try {
    return (0, import_node_fs.readlinkSync)("/proc/self/ns/pid");
  } catch {
    return null;
  }
}
var ownStartCache = null;
function ownProcessStart() {
  if (ownStartCache === null) {
    const start = processStartIdentity(process.pid);
    if (typeof start === "string" && start !== "absent") ownStartCache = start;
    return start;
  }
  return ownStartCache;
}
function isPid(value) {
  return Number.isSafeInteger(value) && value > 0;
}
function isTextOrNull(value) {
  return value === null || typeof value === "string" && value !== "";
}
function readRecord(path7) {
  let value;
  try {
    value = JSON.parse((0, import_node_fs.readFileSync)(path7, "utf8"));
  } catch {
    return null;
  }
  if (value?.version !== RECORD_VERSION || !isPid(value.pid) || value.pid === 1 || !isPid(value.parentPid) || !isTextOrNull(value.processStart) || !isTextOrNull(value.parentStart) || !isTextOrNull(value.pidNamespace ?? null) || typeof value.kind !== "string" || typeof value.group !== "boolean") return null;
  return value;
}
function hasDate(record) {
  return typeof record.createdAt === "string" && Number.isFinite(Date.parse(record.createdAt));
}
function foreignNamespace(record) {
  return !("pidNamespace" in record) || record.pidNamespace !== PID_NAMESPACE;
}
function pidExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}
function groupAlive(pid) {
  if (process.platform === "win32") return false;
  try {
    process.kill(-pid, 0);
  } catch (error) {
    return error?.code === "EPERM";
  }
  return process.platform !== "linux" || procGroupHasLiveMember(pid);
}
function procGroupHasLiveMember(pid) {
  let names;
  try {
    names = (0, import_node_fs.readdirSync)("/proc");
  } catch {
    return true;
  }
  let members = 0;
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    let stat;
    try {
      stat = (0, import_node_fs.readFileSync)(`/proc/${name}/stat`, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ESRCH") continue;
      return true;
    }
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const [state, , group] = fields;
    if (group !== String(pid)) continue;
    members += 1;
    if (state !== "Z" && state !== "X") return true;
    if (state === "Z" && Number(fields[17]) > 1) return true;
  }
  return members === 0;
}
function registryDir() {
  return getGlobalOmcStatePath(REGISTRY_DIR);
}
function registerOwned({ pid, kind, group }) {
  if (process.env.OMC_PROCESS_REGISTRY !== "1" || !isPid(pid)) return null;
  try {
    const processStart = processStartIdentity(pid);
    if (processStart === "absent") return null;
    const record = {
      version: RECORD_VERSION,
      pid,
      processStart,
      parentPid: process.pid,
      parentStart: ownProcessStart(),
      pidNamespace: PID_NAMESPACE,
      kind: String(kind),
      group: group === true,
      createdAt: (/* @__PURE__ */ new Date()).toISOString()
    };
    sweepGone();
    const id = (0, import_node_crypto.randomUUID)();
    const dir = registryDir();
    (0, import_node_fs.mkdirSync)(dir, { recursive: true, mode: 448 });
    (0, import_node_fs.writeFileSync)((0, import_node_path2.join)(dir, `${id}.json`), `${JSON.stringify(record)}
`, { flag: "wx", mode: 384 });
    return { id, pid, group: record.group };
  } catch {
    return null;
  }
}
function unregisterOwned(registration) {
  if (!registration || !UUID.test(registration.id)) return;
  if (registration.group && groupAlive(registration.pid)) return;
  removeRecord(registration.id);
}
function removeRecord(id) {
  try {
    (0, import_node_fs.unlinkSync)((0, import_node_path2.join)(registryDir(), `${id}.json`));
  } catch {
  }
}
function sweepGone() {
  let names;
  try {
    names = (0, import_node_fs.readdirSync)(registryDir());
  } catch {
    return;
  }
  for (const name of names) {
    const id = name.endsWith(".json") ? name.slice(0, -".json".length) : "";
    if (!UUID.test(id)) continue;
    const path7 = (0, import_node_path2.join)(registryDir(), name);
    const record = readRecord(path7);
    if (!record) continue;
    if (foreignNamespace(record)) {
      if (isExpired(record, path7)) removeRecord(id);
      continue;
    }
    if (!hasDate(record) || pidExists(record.pid)) continue;
    if (record.group && groupAlive(record.pid)) continue;
    removeRecord(id);
  }
}
function isExpired(record, path7) {
  let written = hasDate(record) ? Date.parse(record.createdAt) : Number.NaN;
  if (!Number.isFinite(written)) {
    try {
      written = (0, import_node_fs.statSync)(path7).mtimeMs;
    } catch {
      return false;
    }
  }
  return Date.now() - written > FOREIGN_RETENTION_MS;
}

// src/tools/lsp/client.ts
var DECIMAL_INTEGER_TEXT = /^(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/;
var MAX_NODE_TIMER_DELAY_MS = 2147483647;
function parseExactInteger(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const negative = trimmed.startsWith("-");
  const magnitude = negative || trimmed.startsWith("+") ? trimmed.slice(1) : trimmed;
  const match = DECIMAL_INTEGER_TEXT.exec(magnitude);
  if (!match) return null;
  const integerDigits = match[1] ?? "";
  const fractionDigits = match[2] ?? match[3] ?? "";
  const exponent = match[4] === void 0 ? 0 : Number(match[4]);
  const shift = fractionDigits.length - exponent;
  if (shift > 0) {
    const significand = integerDigits + fractionDigits;
    if (/[1-9]/.test(significand)) {
      const trailingZeros = significand.length - significand.replace(/0+$/, "").length;
      if (trailingZeros < shift) return null;
    }
  }
  const parsed = (negative ? -1 : 1) * Number(magnitude);
  return Number.isSafeInteger(parsed) ? parsed : null;
}
function readPositiveIntEnv(name, fallback) {
  const env = process.env[name];
  if (!env || !env.trim()) {
    return fallback;
  }
  const parsed = parseExactInteger(env);
  return parsed !== null && parsed > 0 && parsed <= MAX_NODE_TIMER_DELAY_MS ? parsed : fallback;
}
var DEFAULT_LSP_REQUEST_TIMEOUT_MS = (() => {
  return readPositiveIntEnv("OMC_LSP_TIMEOUT_MS", 15e3);
})();
var LSP_DOCUMENT_OPEN_SETTLE_MS = 100;
function getLspRequestTimeout(serverConfig, method, baseTimeout = DEFAULT_LSP_REQUEST_TIMEOUT_MS) {
  if (method === "initialize" && serverConfig.initializeTimeoutMs) {
    return Math.max(baseTimeout, serverConfig.initializeTimeoutMs);
  }
  return baseTimeout;
}
var OPEN_DOCUMENT_VERSION = 1;
function fileUri(filePath) {
  return (0, import_url2.pathToFileURL)((0, import_path4.resolve)(filePath)).href;
}
function documentKey(filePath) {
  const absolute = (0, import_path4.resolve)(filePath);
  let real;
  try {
    real = (0, import_fs4.realpathSync)(absolute);
  } catch {
    try {
      real = (0, import_path4.join)((0, import_fs4.realpathSync)((0, import_path4.dirname)(absolute)), (0, import_path4.basename)(absolute));
    } catch {
      real = absolute;
    }
  }
  return (0, import_url2.pathToFileURL)(real).href;
}
function uriKey(uri) {
  if (!uri.startsWith("file://")) {
    return uri;
  }
  let decoded;
  try {
    decoded = decodeURIComponent(uri);
  } catch {
    decoded = uri;
  }
  const match = decoded.match(/^(file:\/\/)(\/[a-zA-Z])(:.*)$/);
  if (match) {
    const driveLetter = match[2].charAt(1).toUpperCase();
    decoded = `${match[1]}/${driveLetter}${match[3]}`;
  }
  return decoded;
}
function createCancellationSignal() {
  let cancel;
  const promise = new Promise((resolveCancellation) => {
    cancel = resolveCancellation;
  });
  return { promise, cancel };
}
var LspClient = class _LspClient {
  static MAX_BUFFER_SIZE = 50 * 1024 * 1024;
  // 50MB
  process = null;
  requestId = 0;
  pendingRequests = /* @__PURE__ */ new Map();
  buffer = Buffer.alloc(0);
  notificationTail = Promise.resolve();
  notificationGeneration = 0;
  notificationWaiterRejectors = /* @__PURE__ */ new Set();
  // Open documents by document key, with the URI sent at didOpen: didClose must name that URI.
  openDocuments = /* @__PURE__ */ new Map();
  persistentDocuments = /* @__PURE__ */ new Set();
  // Text last sent to the server, by document key. The server answers from this copy until it is updated, closed or reloaded.
  openTexts = /* @__PURE__ */ new Map();
  // Text read for an open still sending didOpen, so a concurrent edit snapshot sees the same content the server will.
  pendingOpenTexts = /* @__PURE__ */ new Map();
  // LSP document version last sent with didOpen or didChange, by document key.
  openVersions = /* @__PURE__ */ new Map();
  documentOpenPromises = /* @__PURE__ */ new Map();
  documentOperationTails = /* @__PURE__ */ new Map();
  activeDocumentOperations = /* @__PURE__ */ new Set();
  // Document keys whose queue slot the current async operation holds (see queueDocumentOperation).
  heldDocumentKeys = new import_async_hooks.AsyncLocalStorage();
  documentQueueCancellation = createCancellationSignal();
  diagnostics = /* @__PURE__ */ new Map();
  diagnosticPublications = /* @__PURE__ */ new Map();
  // Diagnostic keys whose cached entries were invalidated by another document's refresh and need a fresh didOpen publish.
  invalidatedDiagnostics = /* @__PURE__ */ new Set();
  diagnosticWaiters = /* @__PURE__ */ new Map();
  workspaceRoot;
  serverConfig;
  devContainerContext;
  initialized = false;
  disconnected = false;
  connectionGeneration = 0;
  terminalError = null;
  _serverCapabilities = null;
  _supportsPullDiagnostics = false;
  constructor(workspaceRoot, serverConfig, devContainerContext = null) {
    this.workspaceRoot = (0, import_path4.resolve)(workspaceRoot);
    this.serverConfig = serverConfig;
    this.devContainerContext = devContainerContext;
  }
  /**
   * Start the LSP server and initialize the connection
   */
  async connect() {
    if (this.process) {
      return;
    }
    this.disconnected = false;
    this.terminalError = null;
    const connectionGeneration = ++this.connectionGeneration;
    this.documentQueueCancellation.cancel();
    this.documentQueueCancellation = createCancellationSignal();
    this.buffer = Buffer.alloc(0);
    this.openDocuments.clear();
    this.openTexts.clear();
    this.persistentDocuments.clear();
    this.openVersions.clear();
    this.pendingOpenTexts.clear();
    this.activeDocumentOperations.clear();
    this.invalidatedDiagnostics.clear();
    this.documentOpenPromises.clear();
    this.documentOperationTails.clear();
    this.diagnostics.clear();
    this.diagnosticPublications.clear();
    this.buffer = Buffer.alloc(0);
    this.documentOperationTails.clear();
    this.diagnostics.clear();
    const spawnCommand = this.devContainerContext ? "docker" : this.serverConfig.command;
    if (!await commandExistsAsync(spawnCommand)) {
      throw new Error(
        this.devContainerContext ? `Docker CLI not found. Required to start '${this.serverConfig.command}' inside container ${this.devContainerContext.containerId}.` : `Language server '${this.serverConfig.command}' not found.
Install with: ${this.serverConfig.installHint}`
      );
    }
    if (this.connectionGeneration !== connectionGeneration || this.disconnected) {
      throw new Error("LSP client disconnected during server discovery");
    }
    return new Promise((resolve11, reject) => {
      const command = this.devContainerContext ? "docker" : this.serverConfig.command;
      const args = this.devContainerContext ? ["exec", "-i", "-w", this.devContainerContext.containerWorkspaceRoot, this.devContainerContext.containerId, this.serverConfig.command, ...this.serverConfig.args] : this.serverConfig.args;
      this.process = (0, import_child_process4.spawn)(command, args, {
        cwd: this.workspaceRoot,
        stdio: ["pipe", "pipe", "pipe"],
        shell: !this.devContainerContext && process.platform === "win32",
        windowsHide: true
      });
      const child = this.process;
      const registration = this.devContainerContext ? null : registerOwned({ pid: child.pid ?? 0, kind: "lsp", group: false });
      child.stdout?.on("data", (data) => {
        if (this.process !== child || this.connectionGeneration !== connectionGeneration) return;
        this.handleData(data);
      });
      child.stderr?.on("data", (data) => {
        if (this.process !== child || this.connectionGeneration !== connectionGeneration) return;
        console.error(`LSP stderr: ${data.toString()}`);
      });
      const stdin = child.stdin;
      if (stdin && typeof stdin.on === "function") {
        stdin.on("error", (error) => {
          if (this.process !== child || this.connectionGeneration !== connectionGeneration) return;
          this.handleTransportFailure(error);
        });
        stdin.on("close", () => {
          if (this.process === child && this.connectionGeneration === connectionGeneration && !this.disconnected) {
            this.handleTransportFailure(new Error("LSP stdin closed"));
          }
        });
      }
      child.on("error", (error) => {
        unregisterOwned(registration);
        if (this.process !== child || this.connectionGeneration !== connectionGeneration) return;
        this.handleTransportFailure(error);
        reject(new Error(`Failed to start LSP server: ${error.message}`));
      });
      child.on("exit", (code) => {
        unregisterOwned(registration);
        if (this.process !== child || this.connectionGeneration !== connectionGeneration) return;
        this.process = null;
        this.handleTransportFailure(new Error(`LSP server exited (code ${code})`));
        if (code !== 0) {
          console.error(`LSP server exited with code ${code}`);
        }
      });
      this.initialize().then(() => {
        if (this.process !== child || this.connectionGeneration !== connectionGeneration) {
          reject(new Error("LSP server was replaced during initialization"));
          return;
        }
        this.initialized = true;
        resolve11();
      }).catch((error) => {
        if (this.process === child && this.connectionGeneration === connectionGeneration) {
          this.forceKill();
        } else {
          try {
            child.kill("SIGKILL");
          } catch {
          }
        }
        reject(error);
      });
    });
  }
  /**
   * Synchronously kill the LSP server process.
   * Used in process exit handlers where async operations are not possible.
   */
  forceKill() {
    const error = new Error("LSP client force-killed");
    this.connectionGeneration++;
    this.documentQueueCancellation.cancel();
    this.terminalError = error;
    this.cancelPendingNotificationWrites(error);
    this.rejectPendingRequests(error);
    this.disconnected = true;
    if (this.process) {
      try {
        this.process.kill("SIGKILL");
      } catch {
      }
      this.process = null;
      this.initialized = false;
    }
    this.cancelDiagnosticWaiters(error);
    this.openDocuments.clear();
    this.openTexts.clear();
    this.persistentDocuments.clear();
    this.openVersions.clear();
    this.pendingOpenTexts.clear();
    this.activeDocumentOperations.clear();
    this.invalidatedDiagnostics.clear();
    this.documentOpenPromises.clear();
    this.documentOperationTails.clear();
    this.diagnostics.clear();
    this.diagnosticPublications.clear();
    this.buffer = Buffer.alloc(0);
  }
  /**
   * Disconnect from the LSP server
   */
  async disconnect() {
    const child = this.process;
    const connectionGeneration = this.connectionGeneration;
    try {
      if (child && this.process === child && this.connectionGeneration === connectionGeneration) {
        await this.request("shutdown", null, 3e3);
        if (this.process === child && this.connectionGeneration === connectionGeneration) {
          await Promise.race([
            this.notifyWithBackpressure("exit", null),
            new Promise((resolveTimeout) => setTimeout(resolveTimeout, 250))
          ]);
        }
      }
    } catch {
    } finally {
      if (this.process !== child || this.connectionGeneration !== connectionGeneration) {
        if (child) {
          try {
            child.kill();
          } catch {
          }
        }
      } else {
        const error = new Error("LSP client disconnected");
        this.connectionGeneration++;
        this.documentQueueCancellation.cancel();
        this.terminalError = error;
        this.cancelPendingNotificationWrites(error);
        this.disconnected = true;
        if (child) {
          child.kill();
          this.process = null;
        }
        this.initialized = false;
        this.rejectPendingRequests(new Error("Client disconnected"));
        this.openDocuments.clear();
        this.openTexts.clear();
        this.persistentDocuments.clear();
        this.openVersions.clear();
        this.pendingOpenTexts.clear();
        this.activeDocumentOperations.clear();
        this.invalidatedDiagnostics.clear();
        this.documentOpenPromises.clear();
        this.documentOperationTails.clear();
        this.diagnostics.clear();
        this.buffer = Buffer.alloc(0);
        this.cancelDiagnosticWaiters(new Error("LSP client disconnected"));
      }
    }
  }
  /**
   * Reject all pending requests with the given error.
   * Called on process exit to avoid dangling unresolved promises.
   */
  rejectPendingRequests(error) {
    for (const [id, pending] of this.pendingRequests.entries()) {
      clearTimeout(pending.timeout);
      pending.reject(error);
      this.pendingRequests.delete(id);
    }
  }
  handleTransportFailure(error) {
    if (this.disconnected) return;
    this.connectionGeneration++;
    this.documentQueueCancellation.cancel();
    this.disconnected = true;
    this.terminalError = error;
    this.cancelPendingNotificationWrites(error);
    this.rejectPendingRequests(error);
    this.cancelDiagnosticWaiters(error);
    if (this.process) {
      try {
        this.process.kill("SIGKILL");
      } catch {
      }
      this.process = null;
    }
    this.initialized = false;
    this.openDocuments.clear();
    this.openTexts.clear();
    this.persistentDocuments.clear();
    this.openVersions.clear();
    this.pendingOpenTexts.clear();
    this.activeDocumentOperations.clear();
    this.invalidatedDiagnostics.clear();
    this.documentOpenPromises.clear();
    this.documentOperationTails.clear();
    this.diagnostics.clear();
    this.diagnosticPublications.clear();
    this.buffer = Buffer.alloc(0);
  }
  cancelDiagnosticWaiters(error) {
    for (const waiters of this.diagnosticWaiters.values()) {
      for (const wake of waiters) wake(error);
    }
    this.diagnosticWaiters.clear();
  }
  throwIfTerminal() {
    if (this.terminalError) {
      throw this.terminalError;
    }
    if (this.disconnected) {
      throw new Error("LSP client is disconnected");
    }
  }
  isCurrentConnection(child, connectionGeneration) {
    return child !== null && this.process === child && this.connectionGeneration === connectionGeneration && !this.disconnected;
  }
  assertCurrentConnection(child, connectionGeneration) {
    if (!this.isCurrentConnection(child, connectionGeneration)) {
      throw this.terminalError ?? new Error("LSP connection was replaced");
    }
  }
  /**
   * Handle incoming data from the server
   */
  handleData(data) {
    this.buffer = Buffer.concat([this.buffer, data]);
    if (this.buffer.length > _LspClient.MAX_BUFFER_SIZE) {
      console.error("[LSP] Response buffer exceeded 50MB limit, resetting");
      this.buffer = Buffer.alloc(0);
      this.rejectPendingRequests(new Error("LSP response buffer overflow"));
      return;
    }
    while (true) {
      const headerEnd = this.buffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) break;
      const header = this.buffer.subarray(0, headerEnd).toString();
      const contentLengthMatch = header.match(/Content-Length: (\d+)/i);
      if (!contentLengthMatch) {
        this.buffer = this.buffer.subarray(headerEnd + 4);
        continue;
      }
      const contentLength = parseInt(contentLengthMatch[1], 10);
      const messageStart = headerEnd + 4;
      const messageEnd = messageStart + contentLength;
      if (this.buffer.length < messageEnd) {
        break;
      }
      const messageJson = this.buffer.subarray(messageStart, messageEnd).toString();
      this.buffer = this.buffer.subarray(messageEnd);
      try {
        const message = JSON.parse(messageJson);
        this.handleMessage(message);
      } catch {
      }
    }
  }
  /**
   * Handle a parsed JSON-RPC message
   */
  handleMessage(message) {
    const record = message;
    const hasOwnMethod = Object.prototype.hasOwnProperty.call(message, "method");
    const hasOwnId = Object.prototype.hasOwnProperty.call(message, "id");
    if (hasOwnMethod && typeof record.method === "string") {
      const id = record.id;
      if (hasOwnId) {
        if (typeof id === "string" || typeof id === "number" && Number.isInteger(id)) {
          this.handleServerRequest(message);
        }
        return;
      }
      this.handleNotification(message);
      return;
    }
    if (!hasOwnMethod && hasOwnId && typeof record.id === "number") {
      const response = message;
      const pending = this.pendingRequests.get(response.id);
      if (pending) {
        clearTimeout(pending.timeout);
        this.pendingRequests.delete(response.id);
        if (response.error) {
          pending.reject(new Error(response.error.message));
        } else {
          pending.resolve(response.result);
        }
      }
    }
  }
  /** Reply to unsupported server requests without claiming they succeeded. */
  handleServerRequest(request) {
    const error = request.method === "client/registerCapability" ? { code: -32803, message: "Dynamic capability registration is not supported" } : { code: -32601, message: "Method not found" };
    const response = { jsonrpc: "2.0", id: request.id, error };
    const content = JSON.stringify(response);
    const message = `Content-Length: ${Buffer.byteLength(content)}\r
\r
${content}`;
    void this.enqueueOutboundWrite(() => this.writeMessage(message)).catch(() => {
    });
  }
  /**
   * Handle server notifications
   */
  handleNotification(notification) {
    if (notification.method === "textDocument/publishDiagnostics") {
      const params = this.translateIncomingPayload(notification.params);
      const key = uriKey(params.uri);
      if (params.version !== void 0) {
        const currentVersion = this.openDocumentVersion(key);
        if (currentVersion !== void 0 && params.version !== currentVersion) {
          return;
        }
      }
      this.diagnostics.set(key, params.diagnostics);
      this.diagnosticPublications.set(key, (this.diagnosticPublications.get(key) ?? 0) + 1);
      this.invalidatedDiagnostics.delete(key);
      const waiters = this.diagnosticWaiters.get(key);
      if (waiters && waiters.length > 0) {
        this.diagnosticWaiters.delete(key);
        for (const wake of waiters) wake();
      }
    }
  }
  /** Version of the open document whose server URI has this diagnostic key, or undefined when it is not open. */
  openDocumentVersion(diagnosticKey) {
    for (const [key, hostUri] of this.openDocuments) {
      if (uriKey(hostUri) === diagnosticKey) {
        return this.openVersions.get(key);
      }
    }
    return void 0;
  }
  /** Snapshot of the text the server holds (or is receiving at didOpen) for every open document at this moment. */
  captureOpenTexts() {
    const openTexts = new Map(this.openTexts);
    for (const [key, pending] of this.pendingOpenTexts) {
      if (!openTexts.has(key)) openTexts.set(key, pending.content);
    }
    return (filePath) => openTexts.get(documentKey(filePath));
  }
  /**
   * Send a request to the server
   */
  async request(method, params, timeout) {
    if (!this.process?.stdin) {
      throw new Error("LSP server not connected");
    }
    const effectiveTimeout = timeout ?? getLspRequestTimeout(this.serverConfig, method);
    const id = ++this.requestId;
    const request = {
      jsonrpc: "2.0",
      id,
      method,
      params
    };
    const content = JSON.stringify(request);
    const message = `Content-Length: ${Buffer.byteLength(content)}\r
\r
${content}`;
    return new Promise((resolve11, reject) => {
      const timeoutHandle = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new Error(`LSP request '${method}' timed out after ${effectiveTimeout}ms`));
      }, effectiveTimeout);
      this.pendingRequests.set(id, {
        resolve: resolve11,
        reject,
        timeout: timeoutHandle
      });
      void this.enqueueOutboundWrite(() => {
        if (!this.pendingRequests.has(id)) {
          throw new Error(`LSP request '${method}' is no longer pending`);
        }
        return this.writeMessage(message);
      }).catch((error) => {
        const pending = this.pendingRequests.get(id);
        if (!pending) return;
        clearTimeout(pending.timeout);
        this.pendingRequests.delete(id);
        pending.reject(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }
  /**
   * Send a notification to the server (no response expected)
   */
  notify(method, params) {
    const notification = {
      jsonrpc: "2.0",
      method,
      params
    };
    const content = JSON.stringify(notification);
    const message = `Content-Length: ${Buffer.byteLength(content)}\r
\r
${content}`;
    return this.writeMessage(message);
  }
  async notifyWithBackpressure(method, params) {
    return this.enqueueOutboundWrite(() => this.notify(method, params));
  }
  async enqueueOutboundWrite(write) {
    const generation = this.notificationGeneration;
    const notification = this.notificationTail.then(() => {
      if (generation !== this.notificationGeneration) {
        throw new Error("LSP notification cancelled before write");
      }
      return this.writeWithBackpressure(write);
    });
    this.notificationTail = notification.catch(() => void 0);
    return notification;
  }
  writeMessage(message) {
    if (!this.process?.stdin) {
      throw new Error("LSP client is not connected");
    }
    try {
      return this.process.stdin.write(message);
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      this.handleTransportFailure(failure);
      throw failure;
    }
  }
  async writeWithBackpressure(write) {
    const stdin = this.process?.stdin;
    if (write() || !stdin) {
      return;
    }
    if (typeof stdin.once !== "function" || typeof stdin.off !== "function") {
      return;
    }
    await new Promise((resolveDrain, rejectDrain) => {
      const cleanup = () => {
        stdin.off("drain", handleDrain);
        stdin.off("error", handleError);
        stdin.off("close", handleClose);
        this.notificationWaiterRejectors.delete(handleCancel);
      };
      const handleDrain = () => {
        cleanup();
        resolveDrain();
      };
      const handleError = (error) => {
        cleanup();
        rejectDrain(error);
      };
      const handleClose = () => {
        handleError(new Error("LSP stdin closed before drain"));
      };
      const handleCancel = (error) => {
        handleError(error);
      };
      this.notificationWaiterRejectors.add(handleCancel);
      stdin.once("drain", handleDrain);
      stdin.once("error", handleError);
      stdin.once("close", handleClose);
    });
  }
  cancelPendingNotificationWrites(error) {
    this.notificationGeneration++;
    for (const reject of Array.from(this.notificationWaiterRejectors)) {
      reject(error);
    }
  }
  /**
   * Initialize the LSP connection
   */
  async initialize() {
    const child = this.process;
    const connectionGeneration = this.connectionGeneration;
    const initResult = await this.request("initialize", {
      processId: process.pid,
      rootUri: this.getWorkspaceRootUri(),
      rootPath: this.getServerWorkspaceRoot(),
      capabilities: {
        textDocument: {
          hover: { contentFormat: ["markdown", "plaintext"] },
          definition: { linkSupport: true },
          references: {},
          documentSymbol: { hierarchicalDocumentSymbolSupport: true },
          codeAction: { codeActionLiteralSupport: { codeActionKind: { valueSet: [] } } },
          rename: { prepareSupport: true },
          publishDiagnostics: {
            relatedInformation: true,
            tagSupport: { valueSet: [1, 2] }
          }
        },
        workspace: {
          symbol: {},
          workspaceFolders: true
        }
      },
      initializationOptions: this.serverConfig.initializationOptions || {}
    }, getLspRequestTimeout(this.serverConfig, "initialize"));
    this.assertCurrentConnection(child, connectionGeneration);
    this._serverCapabilities = initResult?.capabilities ?? null;
    this._supportsPullDiagnostics = !!this._serverCapabilities?.diagnosticProvider;
    await this.notifyWithBackpressure("initialized", {});
    this.assertCurrentConnection(child, connectionGeneration);
  }
  /** Host-side workspace root this client was started for. */
  get rootDirectory() {
    return this.workspaceRoot;
  }
  /** Text the server read at didOpen, or undefined when the document is not open. */
  getOpenDocumentText(filePath) {
    return this.openTexts.get(documentKey(filePath));
  }
  /** The URI of a document as the server knows it: the URI it was opened with, or fileUri() when it is not open. */
  openedUri(filePath) {
    return this.openDocuments.get(documentKey(filePath)) ?? fileUri(filePath);
  }
  /**
   * Open a document for editing
   */
  async openDocument(filePath) {
    const key = documentKey(filePath);
    const diagnosticKey = uriKey(this.openedUri(filePath));
    const publicationsBefore = this.diagnosticPublications.get(diagnosticKey) ?? 0;
    let documentFresh = false;
    await this.queueDocumentOperation(key, async () => {
      documentFresh = await this.ensureDocumentOpen(filePath);
      this.persistentDocuments.add(key);
    });
    const dependenciesChanged = await this.refreshOpenDocuments(filePath);
    if (!documentFresh || dependenciesChanged) {
      const preserveDiagnostics = this.diagnostics.has(diagnosticKey) && !this.invalidatedDiagnostics.has(diagnosticKey) && (this.diagnosticPublications.get(diagnosticKey) ?? 0) > publicationsBefore;
      await this.revalidateOpenDocument(filePath, preserveDiagnostics);
    }
  }
  async ensureDocumentOpen(filePath) {
    const key = documentKey(filePath);
    if (this.openDocuments.has(key)) {
      return this.refreshOpenDocument(filePath, key);
    }
    const pending = this.documentOpenPromises.get(key);
    if (pending) return pending;
    const opening = this.performDocumentOpen(filePath, key).finally(() => {
      if (this.documentOpenPromises.get(key) === opening) {
        this.documentOpenPromises.delete(key);
      }
    });
    this.documentOpenPromises.set(key, opening);
    return opening;
  }
  async performDocumentOpen(filePath, key) {
    this.throwIfTerminal();
    const child = this.process;
    const connectionGeneration = this.connectionGeneration;
    const hostUri = fileUri(filePath);
    const uri = this.toServerUri(hostUri);
    if (!(0, import_fs4.existsSync)(filePath)) {
      throw new Error(`File not found: ${filePath}`);
    }
    const content = (0, import_fs4.readFileSync)(filePath, "utf-8");
    const languageId = this.getLanguageId(filePath);
    const pendingOpen = { content };
    this.pendingOpenTexts.set(key, pendingOpen);
    try {
      this.diagnostics.delete(uriKey(hostUri));
      this.invalidatedDiagnostics.delete(uriKey(hostUri));
      await this.notifyWithBackpressure("textDocument/didOpen", {
        textDocument: {
          uri,
          languageId,
          version: OPEN_DOCUMENT_VERSION,
          text: content
        }
      });
      this.assertCurrentConnection(child, connectionGeneration);
      this.openDocuments.set(key, hostUri);
      this.openTexts.set(key, content);
      this.openVersions.set(key, OPEN_DOCUMENT_VERSION);
      await new Promise((resolve11) => setTimeout(resolve11, LSP_DOCUMENT_OPEN_SETTLE_MS));
      this.assertCurrentConnection(child, connectionGeneration);
      this.throwIfTerminal();
      return true;
    } finally {
      if (this.pendingOpenTexts.get(key) === pendingOpen) {
        this.pendingOpenTexts.delete(key);
      }
    }
  }
  /**
   * Brings an already open document up to date with the file on disk. Sessions sharing a daemon reuse
   * their server clients, so a document another session opened must not keep its stale snapshot when
   * the file has changed. Unchanged documents keep their existing version and diagnostics.
   */
  invalidateOpenDocumentDiagnostics(excludeHostUri) {
    const excludedKey = excludeHostUri === void 0 ? void 0 : uriKey(excludeHostUri);
    for (const hostUri of this.openDocuments.values()) {
      const diagnosticKey = uriKey(hostUri);
      if (diagnosticKey === excludedKey) continue;
      this.diagnostics.delete(diagnosticKey);
      this.invalidatedDiagnostics.add(diagnosticKey);
    }
  }
  async refreshOpenDocument(filePath, key) {
    const sentText = this.openTexts.get(key);
    const hostUri = this.openDocuments.get(key);
    if (sentText === void 0 || hostUri === void 0) return false;
    this.throwIfTerminal();
    if (!(0, import_fs4.existsSync)(filePath)) {
      throw new Error(`File not found: ${filePath}`);
    }
    const content = (0, import_fs4.readFileSync)(filePath, "utf-8");
    if (content === sentText) return false;
    const child = this.process;
    const connectionGeneration = this.connectionGeneration;
    const uri = this.toServerUri(hostUri);
    const version = (this.openVersions.get(key) ?? OPEN_DOCUMENT_VERSION) + 1;
    const previousVersion = this.openVersions.get(key);
    this.invalidateOpenDocumentDiagnostics(hostUri);
    this.diagnostics.delete(uriKey(hostUri));
    this.invalidatedDiagnostics.delete(uriKey(hostUri));
    this.openTexts.set(key, content);
    this.openVersions.set(key, version);
    try {
      await this.notifyWithBackpressure("textDocument/didChange", {
        textDocument: { uri, version },
        contentChanges: [{ text: content }]
      });
      this.assertCurrentConnection(child, connectionGeneration);
      this.throwIfTerminal();
      return true;
    } catch (error) {
      if (this.openTexts.get(key) === content) {
        this.openTexts.set(key, sentText);
        if (previousVersion === void 0) this.openVersions.delete(key);
        else this.openVersions.set(key, previousVersion);
      }
      throw error;
    }
  }
  /**
   * Close a document
   */
  async closeDocument(filePath) {
    const key = documentKey(filePath);
    await this.queueDocumentOperation(key, async () => {
      this.persistentDocuments.delete(key);
      await this.closeTransientDocument(filePath);
    });
  }
  async closeTransientDocument(filePath) {
    const key = documentKey(filePath);
    const hostUri = this.openDocuments.get(key);
    const child = this.process;
    const connectionGeneration = this.connectionGeneration;
    if (hostUri === void 0) return;
    try {
      await this.notifyWithBackpressure("textDocument/didClose", {
        textDocument: { uri: this.toServerUri(hostUri) }
      });
    } finally {
      if (this.isCurrentConnection(child, connectionGeneration)) {
        this.openDocuments.delete(key);
        this.openTexts.delete(key);
        this.openVersions.delete(key);
        if (hostUri !== void 0) this.invalidatedDiagnostics.delete(uriKey(hostUri));
      }
    }
  }
  /**
   * Bring every retained document up to date with the file on disk. A shared daemon keeps documents opened by other
   * sessions open in the same language server, and an answer for one file can depend on those buffers.
   */
  async refreshOpenDocuments(skipFilePath) {
    const skipKey = skipFilePath === void 0 ? void 0 : documentKey(skipFilePath);
    let changed = false;
    for (const key of [...this.openDocuments.keys()]) {
      if (key === skipKey) continue;
      await this.queueDocumentOperation(key, async () => {
        const hostUri = this.openDocuments.get(key);
        if (hostUri === void 0) return;
        const filePath = (0, import_url2.fileURLToPath)(hostUri);
        if (!(0, import_fs4.existsSync)(filePath)) {
          changed = true;
          this.invalidateOpenDocumentDiagnostics(hostUri);
          await this.closeTransientDocument(filePath);
          return;
        }
        if (await this.refreshOpenDocument(filePath, key)) changed = true;
      });
    }
    return changed;
  }
  /**
   * Read every open document from disk again. Positions the server answers with come from its copy of a document, so a
   * file edited since it was opened must be reloaded before those positions are used to write the file.
   */
  async reloadOpenDocuments() {
    for (const [key, hostUri] of [...this.openDocuments]) {
      const filePath = (0, import_url2.fileURLToPath)(hostUri);
      await this.queueDocumentOperation(key, async () => {
        await this.closeTransientDocument(filePath);
        if ((0, import_fs4.existsSync)(filePath)) await this.ensureDocumentOpen(filePath);
      });
    }
  }
  /**
   * Run an operation while a document is open, closing only documents opened
   * by this operation. Calls for the same document are serialized so one
   * operation cannot close the document while another is still using it.
   */
  async withOpenDocument(filePath, operation) {
    const key = documentKey(filePath);
    const connectionGeneration = this.connectionGeneration;
    return this.queueDocumentOperation(key, async () => {
      try {
        await this.ensureDocumentOpen(filePath);
        return await operation();
      } finally {
        if (this.connectionGeneration === connectionGeneration && !this.persistentDocuments.has(key)) {
          await this.closeTransientDocument(filePath);
        }
      }
    });
  }
  async queueDocumentOperation(key, operation) {
    const heldSlot = this.heldDocumentKeys.getStore()?.get(key);
    if (heldSlot?.held) {
      if (this.connectionGeneration !== heldSlot.connectionGeneration) {
        throw this.terminalError ?? new Error("LSP connection was replaced");
      }
      this.throwIfTerminal();
      return operation();
    }
    const connectionGeneration = this.connectionGeneration;
    const cancellation = this.documentQueueCancellation.promise;
    const previous = this.documentOperationTails.get(key) ?? Promise.resolve();
    let release;
    const current = new Promise((resolveCurrent) => {
      release = resolveCurrent;
    });
    const tail = previous.catch(() => void 0).then(() => current);
    this.documentOperationTails.set(key, tail);
    const predecessorCompleted = await Promise.race([
      previous.then(() => true, () => true),
      cancellation.then(() => false)
    ]);
    const heldSlots = new Map(this.heldDocumentKeys.getStore());
    const slot = { connectionGeneration, held: true };
    heldSlots.set(key, slot);
    try {
      if (!predecessorCompleted || this.connectionGeneration !== connectionGeneration) {
        throw this.terminalError ?? new Error("LSP connection was replaced");
      }
      this.throwIfTerminal();
      this.activeDocumentOperations.add(key);
      try {
        return await this.heldDocumentKeys.run(heldSlots, operation);
      } finally {
        this.activeDocumentOperations.delete(key);
      }
    } finally {
      slot.held = false;
      release();
      if (this.documentOperationTails.get(key) === tail) {
        this.documentOperationTails.delete(key);
      }
    }
  }
  /**
   * Get the language ID for a file
   */
  getLanguageId(filePath) {
    const ext = (0, import_path4.parse)(filePath).ext.slice(1).toLowerCase();
    const langMap = {
      "ts": "typescript",
      "tsx": "typescriptreact",
      "js": "javascript",
      "jsx": "javascriptreact",
      "mts": "typescript",
      "cts": "typescript",
      "mjs": "javascript",
      "cjs": "javascript",
      "py": "python",
      "rs": "rust",
      "go": "go",
      "c": "c",
      "h": "c",
      "cpp": "cpp",
      "cc": "cpp",
      "hpp": "cpp",
      "java": "java",
      "json": "json",
      "html": "html",
      "css": "css",
      "scss": "scss",
      "yaml": "yaml",
      "yml": "yaml",
      "php": "php",
      "phtml": "php",
      "rb": "ruby",
      "rake": "ruby",
      "gemspec": "ruby",
      "erb": "ruby",
      "lua": "lua",
      "kt": "kotlin",
      "kts": "kotlin",
      "ex": "elixir",
      "exs": "elixir",
      "heex": "elixir",
      "eex": "elixir",
      "cs": "csharp"
    };
    return langMap[ext] || ext;
  }
  /**
   * Convert file path to URI and ensure document is open
   */
  async prepareDocument(filePath) {
    await this.openDocument(filePath);
    return this.toServerUri(this.openedUri(filePath));
  }
  // LSP Request Methods
  /**
   * Get hover information at a position
   */
  async hover(filePath, line, character) {
    const uri = await this.prepareDocument(filePath);
    const result = await this.request("textDocument/hover", {
      textDocument: { uri },
      position: { line, character }
    });
    return this.translateIncomingPayload(result);
  }
  /**
   * Go to definition
   */
  async definition(filePath, line, character) {
    const uri = await this.prepareDocument(filePath);
    const result = await this.request("textDocument/definition", {
      textDocument: { uri },
      position: { line, character }
    });
    return this.translateIncomingPayload(result);
  }
  /**
   * Find all references
   */
  async references(filePath, line, character, includeDeclaration = true) {
    const uri = await this.prepareDocument(filePath);
    const result = await this.request("textDocument/references", {
      textDocument: { uri },
      position: { line, character },
      context: { includeDeclaration }
    });
    return this.translateIncomingPayload(result);
  }
  /**
   * Get document symbols
   */
  async documentSymbols(filePath, captureOpenText) {
    const uri = await this.prepareDocument(filePath);
    captureOpenText?.(this.captureOpenTexts());
    const result = await this.request("textDocument/documentSymbol", {
      textDocument: { uri }
    });
    return this.translateIncomingPayload(result);
  }
  /**
   * Search workspace symbols
   */
  async workspaceSymbols(query) {
    await this.refreshOpenDocuments();
    const result = await this.request("workspace/symbol", { query });
    return this.translateIncomingPayload(result);
  }
  /**
   * Get diagnostics for a file
   */
  getDiagnostics(filePath) {
    const uri = this.openedUri(filePath);
    return this.diagnostics.get(uriKey(uri)) || [];
  }
  /**
   * Whether the server supports LSP 3.17 pull diagnostics (textDocument/diagnostic).
   */
  get supportsPullDiagnostics() {
    return this._supportsPullDiagnostics;
  }
  get isUsable() {
    return !this.disconnected;
  }
  /**
   * Request diagnostics via the LSP 3.17 pull model (textDocument/diagnostic).
   * Only call when supportsPullDiagnostics is true.
   */
  async pullDiagnostics(filePath) {
    const uri = this.toServerUri(this.openedUri(filePath));
    const result = await this.request(
      "textDocument/diagnostic",
      { textDocument: { uri } }
    );
    return (result?.items || []).map((d) => ({
      range: d.range,
      message: d.message,
      severity: d.severity,
      source: d.source,
      code: d.code
    }));
  }
  async revalidateOpenDocumentKey(key, preserveDiagnostics = false) {
    const hostUri = this.openDocuments.get(key);
    const content = this.openTexts.get(key);
    if (hostUri === void 0 || content === void 0) return;
    this.throwIfTerminal();
    const child = this.process;
    const connectionGeneration = this.connectionGeneration;
    const uri = this.toServerUri(hostUri);
    const version = (this.openVersions.get(key) ?? OPEN_DOCUMENT_VERSION) + 1;
    const previousVersion = this.openVersions.get(key);
    const diagnosticKey = uriKey(hostUri);
    this.invalidatedDiagnostics.delete(diagnosticKey);
    if (!preserveDiagnostics) this.diagnostics.delete(diagnosticKey);
    this.openVersions.set(key, version);
    try {
      await this.notifyWithBackpressure("textDocument/didChange", {
        textDocument: { uri, version },
        contentChanges: [{ text: content }]
      });
      this.assertCurrentConnection(child, connectionGeneration);
      this.throwIfTerminal();
    } catch (error) {
      if (this.openVersions.get(key) === version) {
        if (previousVersion === void 0) this.openVersions.delete(key);
        else this.openVersions.set(key, previousVersion);
      }
      throw error;
    }
  }
  async refreshInvalidatedDiagnostics(key) {
    const hostUri = this.openDocuments.get(key);
    if (hostUri === void 0 || !this.invalidatedDiagnostics.has(uriKey(hostUri))) return;
    await this.revalidateOpenDocumentKey(key);
  }
  async revalidateOpenDocument(filePath, preserveDiagnostics = false) {
    const key = documentKey(filePath);
    await this.queueDocumentOperation(key, async () => {
      const revalidation = this.revalidateOpenDocumentKey(key, preserveDiagnostics);
      if (this.notificationWaiterRejectors.size === 0) {
        await revalidation;
      } else {
        void revalidation.catch(() => void 0);
      }
    });
  }
  /** Request a fresh publication for an open document whose cached push diagnostics were invalidated. */
  async ensureFreshDiagnostics(filePath) {
    const key = documentKey(filePath);
    const hostUri = this.openDocuments.get(key);
    if (hostUri === void 0 || !this.invalidatedDiagnostics.has(uriKey(hostUri))) return;
    await this.queueDocumentOperation(key, async () => {
      await this.refreshInvalidatedDiagnostics(key);
    });
  }
  /**
   * Wait for the server to publish diagnostics for a file.
   * Resolves as soon as textDocument/publishDiagnostics fires for the URI,
   * or after `timeoutMs` milliseconds (whichever comes first).
   * This replaces fixed-delay sleeps with a notification-driven approach.
   */
  async waitForDiagnostics(filePath, timeoutMs = 2e3) {
    this.throwIfTerminal();
    const documentKeyValue = documentKey(filePath);
    const openUri = this.openDocuments.get(documentKeyValue);
    if (openUri !== void 0 && this.invalidatedDiagnostics.has(uriKey(openUri))) {
      if (this.activeDocumentOperations.has(documentKeyValue)) {
        await this.refreshInvalidatedDiagnostics(documentKeyValue);
      } else {
        await this.ensureFreshDiagnostics(filePath);
      }
    }
    const uri = this.openedUri(filePath);
    const key = uriKey(uri);
    this.throwIfTerminal();
    if (this.diagnostics.has(key)) {
      return;
    }
    return new Promise((resolve11, reject) => {
      let resolved = false;
      const removeWaiter = (waiter2) => {
        const waiters = this.diagnosticWaiters.get(key);
        if (!waiters) return;
        const remaining = waiters.filter((candidate) => candidate !== waiter2);
        if (remaining.length === 0) {
          this.diagnosticWaiters.delete(key);
        } else {
          this.diagnosticWaiters.set(key, remaining);
        }
      };
      const waiter = (error) => {
        if (!resolved) {
          resolved = true;
          clearTimeout(timer);
          if (error) {
            reject(error);
          } else {
            resolve11();
          }
        }
      };
      const timer = setTimeout(() => {
        if (!resolved) {
          resolved = true;
          removeWaiter(waiter);
          resolve11();
        }
      }, timeoutMs);
      const existing = this.diagnosticWaiters.get(key) || [];
      existing.push(waiter);
      this.diagnosticWaiters.set(key, existing);
    });
  }
  /**
   * Prepare rename (check if rename is valid)
   */
  async prepareRename(filePath, line, character) {
    const uri = await this.prepareDocument(filePath);
    try {
      const result = await this.request("textDocument/prepareRename", {
        textDocument: { uri },
        position: { line, character }
      });
      if (!result) return null;
      return "range" in result ? result.range : result;
    } catch {
      return null;
    }
  }
  /**
   * Rename a symbol
   */
  async rename(filePath, line, character, newName, captureOpenText) {
    const uri = await this.prepareDocument(filePath);
    captureOpenText?.(this.captureOpenTexts());
    const result = await this.request("textDocument/rename", {
      textDocument: { uri },
      position: { line, character },
      newName
    });
    return this.translateIncomingPayload(result);
  }
  /**
   * Get code actions
   */
  async codeActions(filePath, range, diagnostics = []) {
    const uri = await this.prepareDocument(filePath);
    const result = await this.request("textDocument/codeAction", {
      textDocument: { uri },
      range,
      context: { diagnostics }
    });
    return this.translateIncomingPayload(result);
  }
  getServerWorkspaceRoot() {
    return this.devContainerContext?.containerWorkspaceRoot ?? this.workspaceRoot;
  }
  getWorkspaceRootUri() {
    return this.toServerUri((0, import_url2.pathToFileURL)(this.workspaceRoot).href);
  }
  toServerUri(uri) {
    return hostUriToContainerUri(uri, this.devContainerContext);
  }
  toHostUri(uri) {
    return containerUriToHostUri(uri, this.devContainerContext);
  }
  translateIncomingPayload(value) {
    if (!this.devContainerContext || value == null) {
      return value;
    }
    return this.translateIncomingValue(value);
  }
  translateIncomingValue(value) {
    if (Array.isArray(value)) {
      return value.map((item) => this.translateIncomingValue(item));
    }
    if (!value || typeof value !== "object") {
      return value;
    }
    const record = value;
    const translatedEntries = Object.entries(record).map(([key, entryValue]) => {
      if ((key === "uri" || key === "targetUri" || key === "newUri" || key === "oldUri") && typeof entryValue === "string") {
        return [key, this.toHostUri(entryValue)];
      }
      if (key === "changes" && entryValue && typeof entryValue === "object" && !Array.isArray(entryValue)) {
        const translatedChanges = Object.fromEntries(
          Object.entries(entryValue).map(([uri, changeValue]) => [
            this.toHostUri(uri),
            this.translateIncomingValue(changeValue)
          ])
        );
        return [key, translatedChanges];
      }
      return [key, this.translateIncomingValue(entryValue)];
    });
    return Object.fromEntries(translatedEntries);
  }
};
var IDLE_TIMEOUT_MS = readPositiveIntEnv("OMC_LSP_IDLE_TIMEOUT_MS", 5 * 60 * 1e3);
var IDLE_CHECK_INTERVAL_MS = readPositiveIntEnv("OMC_LSP_IDLE_CHECK_INTERVAL_MS", 60 * 1e3);
var LspClientManager = class {
  clients = /* @__PURE__ */ new Map();
  pendingClients = /* @__PURE__ */ new Map();
  clientGeneration = 0;
  disconnecting = null;
  lastUsed = /* @__PURE__ */ new Map();
  inFlightCount = /* @__PURE__ */ new Map();
  idleDeadlines = /* @__PURE__ */ new Map();
  idleTimer = null;
  exitOnSignal;
  cleanupHandlersRegistered = false;
  /**
   * @param options.exitOnSignal Off by default. When on, a signal that no other listener is left to handle
   *   is re-sent to the process so its default action ends it. Only the process owner should enable it.
   */
  constructor(options = {}) {
    this.startIdleCheck();
    this.exitOnSignal = options.exitOnSignal === true;
  }
  /**
   * Registers the cleanup handlers once, when the first LSP server starts. Importing this module or
   * constructing a manager leaves the process signals alone, so a CLI that never starts a server keeps its own handling.
   */
  ensureCleanupHandlers() {
    if (this.cleanupHandlersRegistered) return;
    this.cleanupHandlersRegistered = true;
    this.registerCleanupHandlers(this.exitOnSignal);
  }
  /**
   * Register process exit/signal handlers to kill all spawned LSP server processes.
   * Prevents orphaned language server processes (e.g. kotlin-language-server)
   * when the MCP bridge process exits or a claude session ends.
   */
  registerCleanupHandlers(exitOnSignal) {
    const forceKillAll = () => {
      if (this.idleTimer) {
        clearInterval(this.idleTimer);
        this.idleTimer = null;
      }
      for (const timer of this.idleDeadlines.values()) {
        clearTimeout(timer);
      }
      this.idleDeadlines.clear();
      for (const client of this.clients.values()) {
        try {
          client.forceKill();
        } catch {
        }
      }
      for (const { client } of this.pendingClients.values()) {
        try {
          client.forceKill();
        } catch {
        }
      }
      this.clientGeneration++;
      this.clients.clear();
      this.pendingClients.clear();
      this.lastUsed.clear();
      this.inFlightCount.clear();
    };
    process.on("exit", forceKillAll);
    for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) {
      const onSignal = () => {
        forceKillAll();
        if (!exitOnSignal) return;
        process.off(sig, onSignal);
        if (process.listenerCount(sig) === 0) {
          process.kill(process.pid, sig);
        }
      };
      process.on(sig, onSignal);
    }
  }
  async resolveDiscoveryContext(workspaceRoot) {
    const teardown = this.disconnecting;
    if (teardown) await teardown;
    const generation = this.clientGeneration;
    const devContainerContext = await resolveDevContainerContext(workspaceRoot);
    this.assertNotSuperseded(generation);
    return devContainerContext;
  }
  /**
   * Get or create a client for a file
   */
  async getClientForFile(filePath) {
    const workspaceRoot = this.findWorkspaceRoot(filePath);
    const serverConfig = getServerForFile(filePath, workspaceRoot);
    if (!serverConfig) {
      return null;
    }
    const devContainerContext = await this.resolveDiscoveryContext(workspaceRoot);
    const key = `${workspaceRoot}:${serverConfig.command}:${devContainerContext?.containerId ?? "host"}`;
    while (true) {
      const client = await this.acquireClient(key, workspaceRoot, serverConfig, devContainerContext);
      if (this.clients.get(key) === client && client.isUsable && !this.disconnecting) {
        return client;
      }
    }
  }
  /**
   * Run a function with in-flight tracking for the client serving filePath.
   * While the function is running, the client is protected from idle eviction.
   * The lastUsed timestamp is refreshed on both entry and exit.
   */
  async runWithClientLease(filePath, fn) {
    const workspaceRoot = this.findWorkspaceRoot(filePath);
    const serverConfig = getServerForFile(filePath, workspaceRoot);
    if (!serverConfig) {
      throw new Error(`No language server available for: ${filePath}`);
    }
    const devContainerContext = await this.resolveDiscoveryContext(workspaceRoot);
    const key = `${workspaceRoot}:${serverConfig.command}:${devContainerContext?.containerId ?? "host"}`;
    const client = await this.acquireClientLease(key, workspaceRoot, serverConfig, devContainerContext);
    try {
      return await fn(client);
    } finally {
      if (this.clients.get(key) === client) {
        const count = (this.inFlightCount.get(key) || 1) - 1;
        if (count <= 0) {
          this.inFlightCount.delete(key);
        } else {
          this.inFlightCount.set(key, count);
        }
        this.touchClient(key);
      }
    }
  }
  async getOrCreateClient(key, workspaceRoot, serverConfig, devContainerContext) {
    const existing = this.clients.get(key);
    if (existing?.isUsable) {
      return existing;
    }
    if (existing) {
      existing.forceKill();
      this.clients.delete(key);
      this.clearIdleDeadline(key);
      this.lastUsed.delete(key);
      this.inFlightCount.delete(key);
    }
    let pending = this.pendingClients.get(key);
    if (!pending) {
      this.ensureCleanupHandlers();
      const client = new LspClient(workspaceRoot, serverConfig, devContainerContext);
      const generation = this.clientGeneration;
      const promise = client.connect().then(() => {
        if (generation !== this.clientGeneration) {
          client.forceKill();
          throw new Error("LSP client manager shut down during connection");
        }
        this.clients.set(key, client);
        return client;
      }).finally(() => {
        if (this.pendingClients.get(key)?.client === client) {
          this.pendingClients.delete(key);
        }
      });
      pending = { client, promise };
      this.pendingClients.set(key, pending);
    }
    return pending.promise;
  }
  async acquireClient(key, workspaceRoot, serverConfig, devContainerContext) {
    while (true) {
      const teardown = this.disconnecting;
      if (teardown) {
        await teardown;
      }
      const generation = this.clientGeneration;
      this.startIdleCheck();
      const existing = this.clients.get(key);
      if (existing?.isUsable) {
        this.touchClient(key);
        return existing;
      }
      const client = await this.getOrCreateClient(key, workspaceRoot, serverConfig, devContainerContext);
      if (generation === this.clientGeneration && !this.disconnecting && client.isUsable) {
        this.touchClient(key);
        return client;
      }
    }
  }
  async acquireClientLease(key, workspaceRoot, serverConfig, devContainerContext) {
    while (true) {
      const teardown = this.disconnecting;
      if (teardown) {
        await teardown;
      }
      const generation = this.clientGeneration;
      this.startIdleCheck();
      const existing = this.clients.get(key);
      if (existing?.isUsable) {
        this.touchClient(key);
        this.inFlightCount.set(key, (this.inFlightCount.get(key) || 0) + 1);
        return existing;
      }
      const client = await this.getOrCreateClient(key, workspaceRoot, serverConfig, devContainerContext);
      if (generation === this.clientGeneration && !this.disconnecting && client.isUsable) {
        this.touchClient(key);
        this.inFlightCount.set(key, (this.inFlightCount.get(key) || 0) + 1);
        return client;
      }
    }
  }
  assertNotSuperseded(generation) {
    if (generation !== this.clientGeneration || this.disconnecting) {
      throw new Error("LSP client manager shut down during connection");
    }
  }
  touchClient(key) {
    this.lastUsed.set(key, Date.now());
    this.scheduleIdleDeadline(key);
  }
  scheduleIdleDeadline(key) {
    this.clearIdleDeadline(key);
    const timer = setTimeout(() => {
      this.idleDeadlines.delete(key);
      this.evictClientIfIdle(key);
    }, IDLE_TIMEOUT_MS);
    if (typeof timer === "object" && "unref" in timer) {
      timer.unref();
    }
    this.idleDeadlines.set(key, timer);
  }
  clearIdleDeadline(key) {
    const timer = this.idleDeadlines.get(key);
    if (!timer) {
      return;
    }
    clearTimeout(timer);
    this.idleDeadlines.delete(key);
  }
  /**
   * Find the workspace root for a file
   */
  findWorkspaceRoot(filePath) {
    let dir = (0, import_path4.dirname)((0, import_path4.resolve)(filePath));
    const markers = [
      "build.gradle",
      "build.gradle.kts",
      "settings.gradle",
      "settings.gradle.kts",
      "pom.xml",
      "package.json",
      "tsconfig.json",
      "pyproject.toml",
      "Cargo.toml",
      "go.mod",
      ".git"
    ];
    while (true) {
      const parsed = (0, import_path4.parse)(dir);
      if (parsed.root === dir) {
        break;
      }
      for (const marker of markers) {
        const markerPath = (0, import_path4.join)(dir, marker);
        if ((0, import_fs4.existsSync)(markerPath)) {
          return dir;
        }
      }
      dir = (0, import_path4.dirname)(dir);
    }
    return (0, import_path4.dirname)((0, import_path4.resolve)(filePath));
  }
  /**
   * Start periodic idle check
   */
  startIdleCheck() {
    if (this.idleTimer) return;
    this.idleTimer = setInterval(() => {
      this.evictIdleClients();
    }, IDLE_CHECK_INTERVAL_MS);
    if (this.idleTimer && typeof this.idleTimer === "object" && "unref" in this.idleTimer) {
      this.idleTimer.unref();
    }
  }
  /**
   * Evict clients that haven't been used within IDLE_TIMEOUT_MS.
   * Clients with in-flight requests are never evicted.
   */
  evictIdleClients() {
    for (const key of this.lastUsed.keys()) {
      this.evictClientIfIdle(key);
    }
  }
  evictClientIfIdle(key) {
    const lastUsedTime = this.lastUsed.get(key);
    if (lastUsedTime === void 0) {
      this.clearIdleDeadline(key);
      return;
    }
    const idleFor = Date.now() - lastUsedTime;
    if (idleFor <= IDLE_TIMEOUT_MS) {
      const hasDeadline = this.idleDeadlines.has(key);
      if (!hasDeadline) {
        this.scheduleIdleDeadline(key);
      }
      return;
    }
    if ((this.inFlightCount.get(key) || 0) > 0) {
      this.scheduleIdleDeadline(key);
      return;
    }
    const client = this.clients.get(key);
    this.clearIdleDeadline(key);
    this.clients.delete(key);
    this.lastUsed.delete(key);
    this.inFlightCount.delete(key);
    if (client) {
      client.disconnect().catch(() => {
      });
    }
  }
  /**
   * Disconnect all clients and stop idle checking.
   * Uses Promise.allSettled so one failing disconnect doesn't block others.
   * Maps are always cleared regardless of individual disconnect failures.
   */
  async disconnectAll() {
    if (this.disconnecting) {
      return this.disconnecting;
    }
    const teardown = Promise.resolve().then(() => this.performDisconnectAll());
    this.disconnecting = teardown;
    try {
      await teardown;
    } finally {
      if (this.disconnecting === teardown) {
        this.disconnecting = null;
      }
    }
  }
  async performDisconnectAll() {
    this.clientGeneration++;
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
    for (const timer of this.idleDeadlines.values()) {
      clearTimeout(timer);
    }
    this.idleDeadlines.clear();
    for (const { client } of this.pendingClients.values()) {
      try {
        client.forceKill();
      } catch {
      }
    }
    this.pendingClients.clear();
    const entries = Array.from(this.clients.entries());
    this.clients.clear();
    this.lastUsed.clear();
    this.inFlightCount.clear();
    const results = await Promise.allSettled(
      entries.map(([, client]) => client.disconnect())
    );
    for (let i = 0; i < results.length; i++) {
      const result = results[i];
      if (result.status === "rejected") {
        const key = entries[i][0];
        console.warn(`LSP disconnectAll: failed to disconnect client "${key}": ${result.reason}`);
      }
    }
    this.pendingClients.clear();
  }
  /** Expose in-flight count for testing */
  getInFlightCount(key) {
    return this.inFlightCount.get(key) || 0;
  }
  /** Expose client count for testing */
  get clientCount() {
    return this.clients.size;
  }
  /** Trigger idle eviction manually (exposed for testing) */
  triggerEviction() {
    this.evictIdleClients();
  }
};
var LSP_CLIENT_MANAGER_KEY = "__omcLspClientManager";
var globalWithLspClientManager = globalThis;
var lspClientManager = globalWithLspClientManager[LSP_CLIENT_MANAGER_KEY] ?? (globalWithLspClientManager[LSP_CLIENT_MANAGER_KEY] = new LspClientManager());
async function disconnectAll() {
  return lspClientManager.disconnectAll();
}

// src/tools/lsp-tools.ts
init_zod();
var import_path10 = require("path");
var import_url6 = require("url");

// src/tools/lsp/utils.ts
var import_node_url = require("node:url");
var SYMBOL_KINDS = {
  1: "File",
  2: "Module",
  3: "Namespace",
  4: "Package",
  5: "Class",
  6: "Method",
  7: "Property",
  8: "Field",
  9: "Constructor",
  10: "Enum",
  11: "Interface",
  12: "Function",
  13: "Variable",
  14: "Constant",
  15: "String",
  16: "Number",
  17: "Boolean",
  18: "Array",
  19: "Object",
  20: "Key",
  21: "Null",
  22: "EnumMember",
  23: "Struct",
  24: "Event",
  25: "Operator",
  26: "TypeParameter"
};
var SEVERITY_NAMES = {
  1: "Error",
  2: "Warning",
  3: "Information",
  4: "Hint"
};
function uriToPath(uri) {
  if (uri.startsWith("file://")) {
    try {
      return (0, import_node_url.fileURLToPath)(uri);
    } catch {
      return uri.slice(7);
    }
  }
  return uri;
}
function formatPosition(line, character) {
  return `${line + 1}:${character + 1}`;
}
function formatRange(range) {
  const start = formatPosition(range.start.line, range.start.character);
  const end = formatPosition(range.end.line, range.end.character);
  return start === end ? start : `${start}-${end}`;
}
function locationPath(location) {
  const uri = location.uri || location.targetUri;
  return uri ? uriToPath(uri) : void 0;
}
function locationRange(location) {
  return location.range || location.targetRange || location.targetSelectionRange;
}
function formatLocation(location) {
  const path7 = locationPath(location);
  if (!path7) return "Unknown location";
  const range = locationRange(location);
  if (!range) return path7;
  return `${path7}:${formatRange(range)}`;
}
function groupByFile(items, fileOf, lineOf) {
  const groups = /* @__PURE__ */ new Map();
  for (const item of items) {
    const file = fileOf(item) ?? "Unknown location";
    const lines = groups.get(file);
    if (lines) {
      lines.push(lineOf(item));
    } else {
      groups.set(file, [lineOf(item)]);
    }
  }
  return [...groups].map(([file, lines]) => [`## ${file}`, ...lines].join("\n")).join("\n\n");
}
function formatHover(hover) {
  if (!hover) return "No hover information available";
  let text = "";
  if (typeof hover.contents === "string") {
    text = hover.contents;
  } else if (Array.isArray(hover.contents)) {
    text = hover.contents.map((c) => {
      if (typeof c === "string") return c;
      return c.value;
    }).join("\n\n");
  } else if ("value" in hover.contents) {
    text = hover.contents.value;
  }
  if (hover.range) {
    text += `

Range: ${formatRange(hover.range)}`;
  }
  return text || "No hover information available";
}
function formatLocations(locations, options = {}) {
  if (!locations) return "No locations found";
  const locs = Array.isArray(locations) ? locations : [locations];
  if (locs.length === 0) return "No locations found";
  if (options.grouped) {
    return groupByFile(
      locs,
      (loc) => locationPath(loc),
      (loc) => {
        const range = locationRange(loc);
        return `  ${range ? formatRange(range) : "Unknown range"}`;
      }
    );
  }
  return locs.map((loc) => formatLocation(loc)).join("\n");
}
function formatDocumentSymbols(symbols, indent = 0) {
  if (!symbols || symbols.length === 0) return "No symbols found";
  const lines = [];
  const prefix = "  ".repeat(indent);
  for (const symbol of symbols) {
    const kind = SYMBOL_KINDS[symbol.kind] || "Unknown";
    if ("range" in symbol) {
      const range = formatRange(symbol.range);
      lines.push(`${prefix}${kind}: ${symbol.name} [${range}]`);
      if (symbol.children && symbol.children.length > 0) {
        lines.push(formatDocumentSymbols(symbol.children, indent + 1));
      }
    } else {
      const loc = formatLocation(symbol.location);
      const container = symbol.containerName ? ` (in ${symbol.containerName})` : "";
      lines.push(`${prefix}${kind}: ${symbol.name}${container} [${loc}]`);
    }
  }
  return lines.join("\n");
}
function formatWorkspaceSymbols(symbols, options = {}) {
  if (!symbols || symbols.length === 0) return "No symbols found";
  if (options.grouped) {
    return groupByFile(
      symbols,
      (symbol) => locationPath(symbol.location),
      (symbol) => {
        const kind = SYMBOL_KINDS[symbol.kind] || "Unknown";
        const range = locationRange(symbol.location);
        const container = symbol.containerName ? ` (in ${symbol.containerName})` : "";
        return `  ${range ? formatRange(range) : "Unknown range"} ${kind}: ${symbol.name}${container}`;
      }
    );
  }
  const lines = symbols.map((symbol) => {
    const kind = SYMBOL_KINDS[symbol.kind] || "Unknown";
    const loc = formatLocation(symbol.location);
    const container = symbol.containerName ? ` (in ${symbol.containerName})` : "";
    return `${kind}: ${symbol.name}${container}
  ${loc}`;
  });
  return lines.join("\n\n");
}
function formatDiagnostics(diagnostics, filePath) {
  if (diagnostics.length === 0) return "No diagnostics";
  const lines = diagnostics.map((diag) => {
    const severity = SEVERITY_NAMES[diag.severity || 1] || "Unknown";
    const range = formatRange(diag.range);
    const source = diag.source ? `[${diag.source}]` : "";
    const code = diag.code ? ` (${diag.code})` : "";
    const location = filePath ? `${filePath}:${range}` : range;
    return `${severity}${code}${source}: ${diag.message}
  at ${location}`;
  });
  return lines.join("\n\n");
}
function formatCodeActions(actions) {
  if (!actions || actions.length === 0) return "No code actions available";
  const lines = actions.map((action, index) => {
    const preferred = action.isPreferred ? " (preferred)" : "";
    const kind = action.kind ? ` [${action.kind}]` : "";
    return `${index + 1}. ${action.title}${kind}${preferred}`;
  });
  return lines.join("\n");
}
function formatWorkspaceEdit(edit) {
  if (!edit) return "No edits";
  const lines = [];
  if (edit.changes) {
    for (const [uri, changes] of Object.entries(edit.changes)) {
      const path7 = uriToPath(uri);
      lines.push(`File: ${path7}`);
      for (const change of changes) {
        const range = formatRange(change.range);
        const preview = change.newText.length > 50 ? change.newText.slice(0, 50) + "..." : change.newText;
        lines.push(`  ${range}: "${preview}"`);
      }
    }
  }
  if (edit.documentChanges) {
    for (const docChange of edit.documentChanges) {
      if (docChange.kind !== void 0) {
        const renamed = docChange.newUri !== void 0;
        if (renamed ? docChange.oldUri === void 0 : docChange.uri === void 0) {
          throw new Error(`malformed ${docChange.kind} resource operation`);
        }
        const target = renamed ? `${uriToPath(docChange.oldUri ?? "")} -> ${uriToPath(docChange.newUri ?? "")}` : uriToPath(docChange.uri ?? "");
        lines.push(`${docChange.kind}: ${target}`);
        continue;
      }
      if (!docChange.textDocument || !docChange.edits) {
        throw new Error("malformed document change");
      }
      const path7 = uriToPath(docChange.textDocument.uri);
      lines.push(`File: ${path7}`);
      for (const change of docChange.edits) {
        const range = formatRange(change.range);
        const preview = change.newText.length > 50 ? change.newText.slice(0, 50) + "..." : change.newText;
        lines.push(`  ${range}: "${preview}"`);
      }
    }
  }
  return lines.length > 0 ? lines.join("\n") : "No edits";
}
function countEdits(edit) {
  if (!edit) return { files: 0, edits: 0 };
  let files = 0;
  let edits = 0;
  if (edit.changes) {
    files += Object.keys(edit.changes).length;
    edits += Object.values(edit.changes).reduce((sum, changes) => sum + changes.length, 0);
  }
  if (edit.documentChanges) {
    for (const doc of edit.documentChanges) {
      files += 1;
      if (doc.kind !== void 0) continue;
      if (!doc.edits) throw new Error("malformed document change");
      edits += doc.edits.length;
    }
  }
  return { files, edits };
}

// src/tools/lsp/apply-edit.ts
var import_fs5 = require("fs");
var import_path5 = require("path");
var import_url3 = require("url");
init_atomic_write();
function lspApplyEnabled() {
  return process.env.OMC_LSP_APPLY === "1";
}
function refuse(message) {
  throw new Error(`refused: ${message}`);
}
function isInside(root, target) {
  const rel = (0, import_path5.relative)(root, target);
  const escapes = rel === ".." || rel.startsWith(`..${import_path5.sep}`);
  return rel !== "" && !escapes && !(0, import_path5.isAbsolute)(rel);
}
function pathOfUri(uri) {
  if (!uri.startsWith("file://")) refuse(`not a file URI: ${uri}`);
  try {
    return (0, import_path5.resolve)((0, import_url3.fileURLToPath)(uri));
  } catch {
    refuse(`invalid file URI: ${uri}`);
  }
}
function groupEdits(edit) {
  const byPath = /* @__PURE__ */ new Map();
  const add = (path7, edits) => {
    if (edits.length > 0) byPath.set(path7, [...byPath.get(path7) ?? [], edits]);
  };
  if (!edit.documentChanges?.length) {
    for (const [uri, edits] of Object.entries(edit.changes ?? {})) {
      add(pathOfUri(uri), edits);
    }
  }
  for (const change of edit.documentChanges ?? []) {
    if (change.kind !== void 0) {
      refuse(`resource operation "${change.kind}" is not supported`);
    }
    if (!change.textDocument || !change.edits) {
      refuse("malformed document change");
    }
    add(pathOfUri(change.textDocument.uri), change.edits);
  }
  return byPath;
}
function lineStarts(content) {
  const starts = [0];
  for (let i = 0; i < content.length; i++) {
    const code = content.charCodeAt(i);
    if (code === 10) {
      starts.push(i + 1);
    } else if (code === 13) {
      if (content.charCodeAt(i + 1) === 10) i++;
      starts.push(i + 1);
    }
  }
  return starts;
}
function offsetOf(content, starts, position) {
  const start = starts[position.line];
  if (start === void 0) refuse(`line ${position.line + 1} is outside the file`);
  if (!Number.isInteger(position.character) || position.character < 0) {
    refuse(`invalid character ${position.character} on line ${position.line + 1}`);
  }
  let end = start;
  while (end < content.length && content[end] !== "\n" && content[end] !== "\r") end++;
  return Math.min(start + position.character, end);
}
function applyTextEdits(content, edits, path7) {
  const starts = lineStarts(content);
  const spans = edits.map((edit) => ({
    start: offsetOf(content, starts, edit.range.start),
    end: offsetOf(content, starts, edit.range.end),
    newText: edit.newText
  })).sort((a, b) => a.start - b.start || a.end - b.end);
  let out = "";
  let cursor = 0;
  let previousEnd = 0;
  for (const span of spans) {
    if (span.end < span.start) refuse(`inverted range in ${path7}`);
    if (span.start < previousEnd) refuse(`overlapping edits in ${path7}`);
    out += content.slice(cursor, span.start) + span.newText;
    cursor = span.end;
    previousEnd = span.end;
  }
  return out + content.slice(cursor);
}
function planFile(path7, batches, rootReal, serverText) {
  let real;
  try {
    real = (0, import_fs5.realpathSync)(path7);
  } catch {
    refuse(`file not found: ${path7}`);
  }
  if (!isInside(rootReal, real)) refuse(`outside workspace root: ${path7}`);
  const stat = (0, import_fs5.statSync)(real);
  if (!stat.isFile()) refuse(`not a regular file: ${path7}`);
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode((0, import_fs5.readFileSync)(real));
  } catch {
    refuse(`not UTF-8: ${path7}`);
  }
  if (serverText !== void 0 && serverText !== text) refuse(`changed since the language server read it: ${path7}`);
  return {
    path: real,
    content: batches.reduce((content, edits) => applyTextEdits(content, edits, path7), text),
    mode: stat.mode & 511,
    edits: batches.reduce((sum, edits) => sum + edits.length, 0)
  };
}
function applyWorkspaceEdit(edit, options) {
  const rootReal = (0, import_fs5.realpathSync)((0, import_path5.resolve)(options.workspaceRoot));
  const planned = [];
  const seen = /* @__PURE__ */ new Set();
  for (const [path7, batches] of groupEdits(edit)) {
    const file = planFile(path7, batches, rootReal, options.openText(path7));
    if (seen.has(file.path)) refuse(`two edits target the same file: ${file.path}`);
    seen.add(file.path);
    planned.push(file);
  }
  if (planned.length > 0) {
    atomicWriteBatchSync(planned.map((file) => ({ path: file.path, content: file.content, mode: file.mode })));
  }
  return {
    files: planned.map((file) => file.path),
    edits: planned.reduce((sum, file) => sum + file.edits, 0)
  };
}

// src/tools/diagnostics/index.ts
var import_fs9 = require("fs");
var import_path9 = require("path");

// src/tools/diagnostics/tsc-runner.ts
var import_child_process5 = require("child_process");
var import_fs6 = require("fs");
var import_path6 = require("path");
var TSC_ARGS = ["--noEmit", "--pretty", "false"];
function execFileCapture(file, args, options) {
  return new Promise((resolve11, reject) => {
    (0, import_child_process5.execFile)(file, args, { encoding: "utf-8", windowsHide: true, ...options }, (error, stdout, stderr) => {
      if (error) {
        const failure = error;
        if (failure.stdout === void 0) failure.stdout = stdout;
        if (failure.stderr === void 0) failure.stderr = stderr;
        reject(failure);
        return;
      }
      resolve11({ stdout, stderr });
    });
  });
}
async function isOnWindowsPath(command) {
  try {
    await execFileCapture("where.exe", [command], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
async function runTscDiagnostics(directory) {
  const tsconfigPath = (0, import_path6.join)(directory, "tsconfig.json");
  if (!(0, import_fs6.existsSync)(tsconfigPath)) {
    return {
      success: true,
      diagnostics: [],
      errorCount: 0,
      warningCount: 0
    };
  }
  const typescriptRoot = findTypeScriptPackageRoot(directory);
  const localTscPath = typescriptRoot ? (0, import_path6.join)(typescriptRoot, "bin", "tsc") : null;
  const localTsc = localTscPath && (0, import_fs6.existsSync)(localTscPath) ? localTscPath : null;
  const viaCmd = !localTsc && process.platform === "win32";
  if (viaCmd && !await isOnWindowsPath("tsc")) {
    return tscNotFound(directory, "where.exe found no 'tsc'");
  }
  const [file, args] = localTsc ? [process.execPath, [localTsc, ...TSC_ARGS]] : viaCmd ? [process.env.COMSPEC || "cmd.exe", ["/d", "/s", "/c", ["tsc", ...TSC_ARGS].join(" ")]] : ["tsc", TSC_ARGS];
  try {
    await execFileCapture(file, args, {
      cwd: directory,
      ...viaCmd ? { windowsVerbatimArguments: true } : {}
    });
    return {
      success: true,
      diagnostics: [],
      errorCount: 0,
      warningCount: 0
    };
  } catch (error) {
    if (error.code === "ENOENT") {
      return tscNotFound(directory, error.message);
    }
    const output = error.stdout || error.stderr || "";
    const result = parseTscOutput(output);
    return {
      ...result,
      success: false,
      errorCount: Math.max(1, result.errorCount),
      ...result.diagnostics.length === 0 ? { error: output.trim() || error.message } : {}
    };
  }
}
function tscNotFound(directory, detail) {
  return {
    success: false,
    diagnostics: [],
    errorCount: 1,
    warningCount: 0,
    error: `tsc not found: no typescript package in ${directory} or its parent directories and no tsc on PATH (${detail}). Install typescript in the project to enable TypeScript directory diagnostics.`
  };
}
function parseTscOutput(output) {
  const diagnostics = [];
  const regex = /^(.+)\((\d+),(\d+)\):\s+(error|warning)\s+(TS\d+):\s+(.+)$/gm;
  let match;
  while ((match = regex.exec(output)) !== null) {
    diagnostics.push({
      file: match[1],
      line: parseInt(match[2], 10),
      column: parseInt(match[3], 10),
      severity: match[4],
      code: match[5],
      message: match[6]
    });
  }
  const errorCount = diagnostics.filter((d) => d.severity === "error").length;
  const warningCount = diagnostics.filter((d) => d.severity === "warning").length;
  return {
    success: errorCount === 0,
    diagnostics,
    errorCount,
    warningCount
  };
}

// src/tools/diagnostics/lsp-aggregator.ts
var import_fs7 = require("fs");
var import_path7 = require("path");
var LSP_DIAGNOSTICS_CONCURRENCY = 8;
async function mapWithConcurrency(items, concurrency, mapper) {
  const results = new Array(items.length);
  let nextIndex = 0;
  async function worker() {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      results[index] = await mapper(items[index]);
    }
  }
  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}
function findFiles(directory, extensions, ignoreDirs = []) {
  const results = [];
  const ignoreDirSet = new Set(ignoreDirs);
  function walk(dir) {
    try {
      const entries = (0, import_fs7.readdirSync)(dir).sort();
      for (const entry of entries) {
        const fullPath = (0, import_path7.join)(dir, entry);
        try {
          const stat = (0, import_fs7.statSync)(fullPath);
          if (stat.isDirectory()) {
            if (!ignoreDirSet.has(entry)) {
              walk(fullPath);
            }
          } else if (stat.isFile()) {
            const ext = (0, import_path7.extname)(fullPath);
            if (extensions.includes(ext)) {
              results.push(fullPath);
            }
          }
        } catch (_error) {
          continue;
        }
      }
    } catch (_error) {
      return;
    }
  }
  walk(directory);
  return results;
}
async function runLspAggregatedDiagnostics(directory, extensions = [".ts", ".tsx", ".js", ".jsx"]) {
  const files = findFiles(directory, extensions, ["node_modules", "dist", "build", ".git"]);
  const allDiagnostics = [];
  const skippedFiles = [];
  const installHintSet = /* @__PURE__ */ new Set();
  const fileResults = await mapWithConcurrency(files, LSP_DIAGNOSTICS_CONCURRENCY, async (file) => {
    if (!getServerForFile(file)) {
      return {
        file,
        skippedReason: "no language server registered for extension"
      };
    }
    try {
      const diagnostics = await lspClientManager.runWithClientLease(file, async (client) => {
        await client.refreshOpenDocuments?.(file);
        return client.withOpenDocument(file, async () => {
          if (client.supportsPullDiagnostics) {
            return client.pullDiagnostics(file);
          }
          await client.waitForDiagnostics(file, LSP_DIAGNOSTICS_WAIT_MS);
          return client.getDiagnostics(file);
        });
      });
      return { file, diagnostics };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { file, skippedReason: message };
    }
  });
  let filesChecked = 0;
  for (const result of fileResults) {
    if (result.diagnostics) {
      filesChecked++;
      for (const diagnostic of result.diagnostics) {
        allDiagnostics.push({
          file: result.file,
          diagnostic
        });
      }
      continue;
    }
    const message = result.skippedReason ?? "unknown LSP diagnostics failure";
    const match = message.match(/^Language server '([^']+)' not found\.\nInstall with: (.+)$/s);
    if (match) {
      installHintSet.add(match[2].trim());
      skippedFiles.push({
        file: result.file,
        reason: `missing language server: ${match[1]}`
      });
    } else {
      skippedFiles.push({ file: result.file, reason: message });
    }
  }
  const errorCount = allDiagnostics.filter((d) => d.diagnostic.severity === 1).length;
  const warningCount = allDiagnostics.filter((d) => d.diagnostic.severity === 2).length;
  const installHints = Array.from(installHintSet);
  const allFilesSkipped = filesChecked === 0 && files.length > 0;
  return {
    success: errorCount === 0 && skippedFiles.length === 0 && !allFilesSkipped,
    diagnostics: allDiagnostics,
    errorCount,
    warningCount,
    filesChecked,
    skippedFiles,
    installHints
  };
}

// src/tools/grouped-file-output.ts
init_worktree_paths();
function isGroupedOutputEnabled() {
  return process.env.OMC_GROUPED_OUTPUT === "1";
}
function currentOutputContext() {
  return { groupedOutput: isGroupedOutputEnabled(), cwd: process.cwd() };
}

// src/tools/diagnostics/index.ts
var LSP_DIAGNOSTICS_WAIT_MS = 300;
async function runDirectoryDiagnostics(directory, strategy = "auto", grouped = isGroupedOutputEnabled()) {
  const tsconfigPath = (0, import_path9.join)(directory, "tsconfig.json");
  const hasTsconfig = (0, import_fs9.existsSync)(tsconfigPath);
  let useStrategy;
  if (strategy === "auto") {
    useStrategy = hasTsconfig ? "tsc" : "lsp";
  } else {
    useStrategy = strategy;
  }
  if (useStrategy === "tsc" && hasTsconfig) {
    return formatTscResult(await runTscDiagnostics(directory));
  } else {
    return formatLspResult(await runLspAggregatedDiagnostics(directory), { grouped });
  }
}
function formatTscResult(result) {
  let diagnostics = "";
  let summary = "";
  if (result.diagnostics.length === 0) {
    diagnostics = result.success ? "No diagnostics found. All files are clean!" : result.error || "TypeScript compiler failed without file-position diagnostics.";
    summary = result.success ? "TypeScript check passed: 0 errors, 0 warnings" : `TypeScript check failed: ${result.errorCount} errors, ${result.warningCount} warnings`;
  } else {
    const byFile = /* @__PURE__ */ new Map();
    for (const diag of result.diagnostics) {
      if (!byFile.has(diag.file)) {
        byFile.set(diag.file, []);
      }
      byFile.get(diag.file).push(diag);
    }
    const fileOutputs = [];
    for (const [file, diags] of byFile) {
      let fileOutput = `${file}:
`;
      for (const diag of diags) {
        fileOutput += `  ${diag.line}:${diag.column} - ${diag.severity} ${diag.code}: ${diag.message}
`;
      }
      fileOutputs.push(fileOutput);
    }
    diagnostics = fileOutputs.join("\n");
    summary = `TypeScript check ${result.success ? "passed" : "failed"}: ${result.errorCount} errors, ${result.warningCount} warnings`;
  }
  return {
    strategy: "tsc",
    success: result.success,
    errorCount: result.errorCount,
    warningCount: result.warningCount,
    diagnostics,
    summary
  };
}
function formatLspResult(result, options = {}) {
  let diagnostics = "";
  let summary = "";
  if (result.diagnostics.length === 0 && result.installHints.length === 0 && result.skippedFiles.length === 0) {
    diagnostics = `Checked ${result.filesChecked} files. No diagnostics found!`;
    summary = `LSP check passed: 0 errors, 0 warnings (${result.filesChecked} files)`;
  } else {
    const hasSkips = result.skippedFiles.length > 0;
    const parts = [];
    if (result.installHints.length > 0) {
      const hintLines = result.installHints.map((h) => `  - ${h}`).join("\n");
      parts.push(
        `\u26A0 Missing language servers detected:
${hintLines}
Install the language server(s) above and re-run, or these files cannot be checked.`
      );
    }
    if (result.diagnostics.length > 0) {
      const byFile = /* @__PURE__ */ new Map();
      for (const item of result.diagnostics) {
        if (!byFile.has(item.file)) {
          byFile.set(item.file, []);
        }
        byFile.get(item.file).push(item);
      }
      const fileOutputs = [];
      for (const [file, items] of byFile) {
        const diags = items.map((i) => i.diagnostic);
        fileOutputs.push(
          options.grouped ? `## ${file}
${formatDiagnostics(diags)}` : `${file}:
${formatDiagnostics(diags, file)}`
        );
      }
      parts.push(fileOutputs.join("\n\n"));
    }
    if (hasSkips) {
      parts.push(`Skipped ${result.skippedFiles.length} file(s) due to missing or unregistered language servers.`);
    }
    diagnostics = parts.join("\n\n");
    summary = hasSkips ? `LSP check incomplete: ${result.errorCount} errors, ${result.warningCount} warnings (${result.filesChecked}/${result.filesChecked + result.skippedFiles.length} files checked)` : `LSP check ${result.success ? "passed" : "failed"}: ${result.errorCount} errors, ${result.warningCount} warnings (${result.filesChecked} files)`;
  }
  return {
    strategy: "lsp",
    success: result.success,
    errorCount: result.errorCount,
    warningCount: result.warningCount,
    diagnostics,
    summary
  };
}

// src/tools/lsp-tools.ts
init_client();
async function withLspClient(filePath, operation, fn) {
  try {
    const serverConfig = getServerForFile(filePath);
    if (!serverConfig) {
      return {
        isError: true,
        content: [{
          type: "text",
          text: `No language server available for file type: ${filePath}

Use lsp_servers tool to see available language servers.`
        }]
      };
    }
    const result = await lspClientManager.runWithClientLease(filePath, async (client) => {
      return fn(client);
    });
    return {
      content: [{
        type: "text",
        text: String(result)
      }]
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("not found")) {
      return {
        isError: true,
        content: [{
          type: "text",
          text: `${message}`
        }]
      };
    }
    return {
      isError: true,
      content: [{
        type: "text",
        text: `Error in ${operation}: ${message}`
      }]
    };
  }
}
async function applyEditToDisk(client, edit, openText = (filePath) => client.getOpenDocumentText(filePath)) {
  const applied = applyWorkspaceEdit(edit, {
    workspaceRoot: client.rootDirectory,
    openText
  });
  for (const filePath of applied.files) {
    await client.closeDocument(filePath);
  }
  const list = applied.files.map((filePath) => `  ${filePath}`).join("\n");
  return `applied ${applied.files.length} file(s), ${applied.edits} edit(s)${list ? `:
${list}` : ""}`;
}
function flattenSymbols(symbols) {
  return symbols.flatMap((symbol) => {
    if ("location" in symbol) {
      return [{ name: symbol.name, range: symbol.location.range }];
    }
    return [{ name: symbol.name, range: symbol.range }, ...flattenSymbols(symbol.children ?? [])];
  });
}
var lspHoverTool = {
  name: "lsp_hover",
  description: "Get type information, documentation, and signature at a specific position in a file. Useful for understanding what a symbol represents.",
  schema: {
    file: external_exports.string().describe("Path to the source file"),
    line: external_exports.number().int().min(1).describe("Line number (1-indexed)"),
    character: external_exports.number().int().min(0).describe("Character position in the line (0-indexed)")
  },
  handler: async (args) => {
    const { file, line, character } = args;
    return withLspClient(file, "hover", async (client) => {
      const hover = await client.hover(file, line - 1, character);
      return formatHover(hover);
    });
  }
};
var lspGotoDefinitionTool = {
  name: "lsp_goto_definition",
  description: "Find the definition location of a symbol (function, variable, class, etc.). Returns the file path and position where the symbol is defined.",
  schema: {
    file: external_exports.string().describe("Path to the source file"),
    line: external_exports.number().int().min(1).describe("Line number (1-indexed)"),
    character: external_exports.number().int().min(0).describe("Character position in the line (0-indexed)")
  },
  handler: async (args, outputContext = currentOutputContext()) => {
    const { file, line, character } = args;
    return withLspClient(file, "goto definition", async (client) => {
      const locations = await client.definition(file, line - 1, character);
      return formatLocations(locations, { grouped: outputContext.groupedOutput });
    });
  }
};
var lspFindReferencesTool = {
  name: "lsp_find_references",
  description: "Find all references to a symbol across the codebase. Useful for understanding usage patterns and impact of changes.",
  schema: {
    file: external_exports.string().describe("Path to the source file"),
    line: external_exports.number().int().min(1).describe("Line number (1-indexed)"),
    character: external_exports.number().int().min(0).describe("Character position in the line (0-indexed)"),
    includeDeclaration: external_exports.boolean().optional().describe("Include the declaration in results (default: true)")
  },
  handler: async (args, outputContext = currentOutputContext()) => {
    const { file, line, character, includeDeclaration = true } = args;
    return withLspClient(file, "find references", async (client) => {
      const locations = await client.references(file, line - 1, character, includeDeclaration);
      if (!locations || locations.length === 0) {
        return "No references found";
      }
      return `Found ${locations.length} reference(s):

${formatLocations(locations, { grouped: outputContext.groupedOutput })}`;
    });
  }
};
var lspDocumentSymbolsTool = {
  name: "lsp_document_symbols",
  description: "Get a hierarchical outline of all symbols in a file (functions, classes, variables, etc.). Useful for understanding file structure.",
  schema: {
    file: external_exports.string().describe("Path to the source file")
  },
  handler: async (args) => {
    const { file } = args;
    return withLspClient(file, "document symbols", async (client) => {
      const symbols = await client.documentSymbols(file);
      return formatDocumentSymbols(symbols);
    });
  }
};
var lspWorkspaceSymbolsTool = {
  name: "lsp_workspace_symbols",
  description: "Search for symbols (functions, classes, etc.) across the entire workspace by name. Useful for finding definitions without knowing the exact file.",
  schema: {
    query: external_exports.string().describe("Symbol name or pattern to search"),
    file: external_exports.string().describe("Any file in the workspace (used to determine which language server to use)")
  },
  handler: async (args, outputContext = currentOutputContext()) => {
    const { query, file } = args;
    return withLspClient(file, "workspace symbols", async (client) => {
      const symbols = await client.workspaceSymbols(query);
      if (!symbols || symbols.length === 0) {
        return `No symbols found matching: ${query}`;
      }
      return `Found ${symbols.length} symbol(s) matching "${query}":

${formatWorkspaceSymbols(symbols, { grouped: outputContext.groupedOutput })}`;
    });
  }
};
var lspDiagnosticsTool = {
  name: "lsp_diagnostics",
  description: "Get language server diagnostics (errors, warnings, hints) for a file. Useful for finding issues without running the compiler.",
  schema: {
    file: external_exports.string().describe("Path to the source file"),
    severity: external_exports.enum(["error", "warning", "info", "hint"]).optional().describe("Filter by severity level")
  },
  handler: async (args) => {
    const { file, severity } = args;
    return withLspClient(file, "diagnostics", async (client) => {
      await client.openDocument(file);
      let diagnostics;
      if (client.supportsPullDiagnostics) {
        diagnostics = await client.pullDiagnostics(file);
      } else {
        await client.waitForDiagnostics(file, LSP_DIAGNOSTICS_WAIT_MS2);
        diagnostics = client.getDiagnostics(file);
      }
      if (severity) {
        const severityMap = {
          "error": 1,
          "warning": 2,
          "info": 3,
          "hint": 4
        };
        const severityNum = severityMap[severity];
        diagnostics = diagnostics.filter((d) => d.severity === severityNum);
      }
      if (diagnostics.length === 0) {
        return severity ? `No ${severity} diagnostics in ${file}` : `No diagnostics in ${file}`;
      }
      return `Found ${diagnostics.length} diagnostic(s):

${formatDiagnostics(diagnostics, file)}`;
    });
  }
};
var lspServersTool = {
  name: "lsp_servers",
  description: "List all known language servers and their installation status. Shows which servers are available and how to install missing ones.",
  schema: {},
  handler: async () => {
    const servers = await getAllServers();
    const installed = servers.filter((s) => s.installed);
    const notInstalled = servers.filter((s) => !s.installed);
    let text = "## Language Server Status\n\n";
    if (installed.length > 0) {
      text += "### Installed:\n";
      for (const server of installed) {
        text += `- ${server.name} (${server.command})
`;
        text += `  Extensions: ${server.extensions.join(", ")}
`;
      }
      text += "\n";
    }
    if (notInstalled.length > 0) {
      text += "### Not Installed:\n";
      for (const server of notInstalled) {
        text += `- ${server.name} (${server.command})
`;
        text += `  Extensions: ${server.extensions.join(", ")}
`;
        text += `  Install: ${server.installHint}
`;
      }
    }
    return {
      content: [{
        type: "text",
        text
      }]
    };
  }
};
var lspPrepareRenameTool = {
  name: "lsp_prepare_rename",
  description: "Check if a symbol at the given position can be renamed. Returns the range of the symbol if rename is possible.",
  schema: {
    file: external_exports.string().describe("Path to the source file"),
    line: external_exports.number().int().min(1).describe("Line number (1-indexed)"),
    character: external_exports.number().int().min(0).describe("Character position in the line (0-indexed)")
  },
  handler: async (args) => {
    const { file, line, character } = args;
    return withLspClient(file, "prepare rename", async (client) => {
      const range = await client.prepareRename(file, line - 1, character);
      if (!range) {
        return "Cannot rename symbol at this position";
      }
      return `Rename possible. Symbol range: line ${range.start.line + 1}, col ${range.start.character + 1} to line ${range.end.line + 1}, col ${range.end.character + 1}`;
    });
  }
};
var lspRenameTool = {
  name: "lsp_rename",
  description: "Rename a symbol (variable, function, class, etc.) across all files in the project. Returns the list of edits that would be made. Does NOT apply the changes unless apply is true and OMC_LSP_APPLY=1.",
  schema: {
    file: external_exports.string().describe("Path to the source file"),
    line: external_exports.number().int().min(1).describe("Line number (1-indexed)"),
    character: external_exports.number().int().min(0).describe("Character position in the line (0-indexed)"),
    newName: external_exports.string().min(1).describe("New name for the symbol"),
    apply: external_exports.boolean().optional().describe("Write the edits to disk. Takes effect only when OMC_LSP_APPLY=1")
  },
  handler: async (args) => {
    const { file, line, character, newName, apply } = args;
    return withLspClient(file, "rename", async (client) => {
      if (apply && lspApplyEnabled()) await client.reloadOpenDocuments();
      let openText;
      const edit = await client.rename(file, line - 1, character, newName, (snapshot) => {
        openText = snapshot;
      });
      if (!edit) {
        return "Rename failed or no edits returned";
      }
      if (apply && lspApplyEnabled()) {
        return applyEditToDisk(client, edit, openText);
      }
      const { files, edits } = countEdits(edit);
      return `Rename to "${newName}" would affect ${files} file(s) with ${edits} edit(s):

${formatWorkspaceEdit(edit)}

Note: Use the Edit tool to apply these changes.`;
    });
  }
};
var lspReplaceSymbolTool = {
  name: "lsp_replace_symbol",
  description: "[DEPRECATED: use Read, then Edit] Replace the full range of one named symbol (declaration included) with new_body and write the file. Requires OMC_LSP_APPLY=1. Fails unless exactly one symbol in the file has that name. Returns diagnostics for the file after the write.",
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  schema: {
    file: external_exports.string().describe("Path to the source file"),
    symbol: external_exports.string().min(1).describe("Exact name of the symbol; must match exactly one symbol in the file"),
    new_body: external_exports.string().describe("Replacement text for the symbol range, including its declaration")
  },
  handler: async (args) => {
    const { file, symbol, new_body } = args;
    if (!lspApplyEnabled()) {
      return {
        isError: true,
        content: [{
          type: "text",
          text: "lsp_replace_symbol is disabled. Set OMC_LSP_APPLY=1 to let LSP tools write edits to disk."
        }]
      };
    }
    return withLspClient(file, "replace symbol", async (client) => {
      await client.reloadOpenDocuments();
      let openText;
      const outline = flattenSymbols(await client.documentSymbols(file, (snapshot) => {
        openText = snapshot;
      }) ?? []);
      const matches = outline.filter((candidate) => candidate.name === symbol);
      if (matches.length === 0) {
        const names = [...new Set(outline.map((candidate) => candidate.name))].slice(0, 50);
        throw new Error(`symbol "${symbol}" not found in ${file}. Symbols: ${names.join(", ") || "none"}`);
      }
      if (matches.length > 1) {
        const lines = matches.map((candidate) => candidate.range.start.line + 1).join(", ");
        throw new Error(`symbol "${symbol}" matches ${matches.length} symbols in ${file} (lines ${lines}); the name must be unique`);
      }
      const edit = {
        changes: {
          [(0, import_url6.pathToFileURL)((0, import_path10.resolve)(file)).href]: [{ range: matches[0].range, newText: new_body }]
        }
      };
      const summary = await applyEditToDisk(client, edit, openText);
      await client.openDocument(file);
      let diagnostics;
      if (client.supportsPullDiagnostics) {
        diagnostics = await client.pullDiagnostics(file);
      } else {
        await client.waitForDiagnostics(file, LSP_DIAGNOSTICS_WAIT_MS2);
        diagnostics = client.getDiagnostics(file);
      }
      if (diagnostics.length === 0) {
        return `${summary}

No diagnostics in ${file}`;
      }
      return `${summary}

Found ${diagnostics.length} diagnostic(s):

${formatDiagnostics(diagnostics, file)}`;
    });
  }
};
var lspCodeActionsTool = {
  name: "lsp_code_actions",
  description: "Get available code actions (refactorings, quick fixes) for a selection. Returns a list of possible actions that can be applied.",
  schema: {
    file: external_exports.string().describe("Path to the source file"),
    startLine: external_exports.number().int().min(1).describe("Start line of selection (1-indexed)"),
    startCharacter: external_exports.number().int().min(0).describe("Start character of selection (0-indexed)"),
    endLine: external_exports.number().int().min(1).describe("End line of selection (1-indexed)"),
    endCharacter: external_exports.number().int().min(0).describe("End character of selection (0-indexed)")
  },
  handler: async (args) => {
    const { file, startLine, startCharacter, endLine, endCharacter } = args;
    return withLspClient(file, "code actions", async (client) => {
      const range = {
        start: { line: startLine - 1, character: startCharacter },
        end: { line: endLine - 1, character: endCharacter }
      };
      const actions = await client.codeActions(file, range);
      return formatCodeActions(actions);
    });
  }
};
var lspCodeActionResolveTool = {
  name: "lsp_code_action_resolve",
  description: "Get the full edit details for a specific code action. Use after lsp_code_actions to see what changes an action would make.",
  schema: {
    file: external_exports.string().describe("Path to the source file"),
    startLine: external_exports.number().int().min(1).describe("Start line of selection (1-indexed)"),
    startCharacter: external_exports.number().int().min(0).describe("Start character of selection (0-indexed)"),
    endLine: external_exports.number().int().min(1).describe("End line of selection (1-indexed)"),
    endCharacter: external_exports.number().int().min(0).describe("End character of selection (0-indexed)"),
    actionIndex: external_exports.number().int().min(1).describe("Index of the action (1-indexed, from lsp_code_actions output)")
  },
  handler: async (args) => {
    const { file, startLine, startCharacter, endLine, endCharacter, actionIndex } = args;
    return withLspClient(file, "code action resolve", async (client) => {
      const range = {
        start: { line: startLine - 1, character: startCharacter },
        end: { line: endLine - 1, character: endCharacter }
      };
      const actions = await client.codeActions(file, range);
      if (!actions || actions.length === 0) {
        return "No code actions available";
      }
      if (actionIndex < 1 || actionIndex > actions.length) {
        return `Invalid action index. Available actions: 1-${actions.length}`;
      }
      const action = actions[actionIndex - 1];
      let result = `Action: ${action.title}
`;
      if (action.kind) result += `Kind: ${action.kind}
`;
      if (action.isPreferred) result += `(Preferred)
`;
      if (action.edit) {
        result += `
Edits:
${formatWorkspaceEdit(action.edit)}`;
      }
      if (action.command) {
        result += `
Command: ${action.command.title} (${action.command.command})`;
      }
      return result;
    });
  }
};
var lspDiagnosticsDirectoryTool = {
  name: "lsp_diagnostics_directory",
  description: "Run project-level diagnostics on a directory using tsc --noEmit (preferred) or LSP iteration (fallback). Useful for checking the entire codebase for errors.",
  schema: {
    directory: external_exports.string().describe("Project directory to check"),
    strategy: external_exports.enum(["tsc", "lsp", "auto"]).optional().describe('Strategy to use: "tsc" (TypeScript compiler), "lsp" (Language Server iteration), or "auto" (default: auto-detect)')
  },
  handler: async (args, outputContext = currentOutputContext()) => {
    const { directory, strategy = "auto" } = args;
    try {
      const result = await runDirectoryDiagnostics(directory, strategy, outputContext.groupedOutput);
      let output = `## Directory Diagnostics

`;
      output += `Strategy: ${result.strategy}
`;
      output += `Summary: ${result.summary}

`;
      if (result.errorCount > 0 || result.warningCount > 0) {
        output += `### Diagnostics

${result.diagnostics}`;
      } else {
        output += result.diagnostics;
      }
      return {
        content: [{
          type: "text",
          text: output
        }]
      };
    } catch (error) {
      return {
        isError: true,
        content: [{
          type: "text",
          text: `Error running directory diagnostics: ${error instanceof Error ? error.message : String(error)}`
        }]
      };
    }
  }
};
var lspLocalTools = [
  lspHoverTool,
  lspGotoDefinitionTool,
  lspFindReferencesTool,
  lspDocumentSymbolsTool,
  lspWorkspaceSymbolsTool,
  lspDiagnosticsTool,
  lspDiagnosticsDirectoryTool,
  lspServersTool,
  lspPrepareRenameTool,
  lspRenameTool,
  lspCodeActionsTool,
  lspCodeActionResolveTool,
  // Registered only when writes are switched on, so the default tool list is unchanged.
  ...lspApplyEnabled() ? [lspReplaceSymbolTool] : []
];
var daemonFallbackReported = false;
var MAX_TIMER_MS = 2147483647;
var LSP_DIRECTORY_DIAGNOSTICS_TIMEOUT_MS = 30 * 60 * 1e3;
var LSP_DIAGNOSTICS_WAIT_MS2 = 3e4;
function daemonCallTimeoutMs(toolName) {
  if (toolName === "lsp_diagnostics_directory") {
    return Math.min(LSP_DIRECTORY_DIAGNOSTICS_TIMEOUT_MS, MAX_TIMER_MS);
  }
  const longestStart = Math.max(
    DEFAULT_LSP_REQUEST_TIMEOUT_MS,
    ...Object.values(LSP_SERVERS).map((server) => server.initializeTimeoutMs ?? 0)
  );
  const diagnosticsWait = Math.max(DEFAULT_LSP_REQUEST_TIMEOUT_MS, LSP_DIAGNOSTICS_WAIT_MS2);
  if (toolName === "lsp_replace_symbol") {
    return Math.min(
      longestStart + 2 * LSP_DOCUMENT_OPEN_SETTLE_MS + DEFAULT_LSP_REQUEST_TIMEOUT_MS + diagnosticsWait,
      MAX_TIMER_MS
    );
  }
  const waitAfterStart = toolName === "lsp_diagnostics" ? diagnosticsWait : DEFAULT_LSP_REQUEST_TIMEOUT_MS;
  return Math.min(longestStart + LSP_DOCUMENT_OPEN_SETTLE_MS + waitAfterStart, MAX_TIMER_MS);
}
function routeThroughDaemon(tool) {
  const localHandler = tool.handler;
  const timeoutMs = daemonCallTimeoutMs(tool.name);
  const routed = {
    ...tool,
    handler: async (args) => {
      try {
        const { callLspDaemon: callLspDaemon2 } = await Promise.resolve().then(() => (init_ensure(), ensure_exports));
        return await callLspDaemon2(tool.name, args, currentOutputContext(), timeoutMs);
      } catch (error) {
        if (!(error instanceof LspDaemonUnavailableError) || error.dispatched) throw error;
        if (!daemonFallbackReported) {
          daemonFallbackReported = true;
          console.error(`LSP daemon unavailable, using local LSP tools: ${error.message}`);
        }
        return localHandler(args);
      }
    }
  };
  return routed;
}
var lspTools = isLspDaemonEnabled() ? lspLocalTools.map(routeThroughDaemon) : lspLocalTools;

// src/tools/lsp/daemon/entry.ts
init_ensure();
init_server();
hardenWindowsExeSearch();
function argValue(name) {
  const index = process.argv.indexOf(name);
  const value = index === -1 ? void 0 : process.argv[index + 1];
  if (!value) {
    console.error(`lsp-daemon: missing ${name}`);
    process.exit(2);
  }
  return value;
}
async function runDaemon() {
  const server = await startLspDaemonServer({
    socketPath: argValue("--socket"),
    pidPath: argValue("--pid"),
    tools: lspLocalTools,
    onExit: async () => {
      await disconnectAll();
      process.exit(0);
    }
  });
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
    process.on(signal, () => {
      void server.close();
    });
  }
}
async function printStatus() {
  const paths = resolveLspDaemonPaths();
  const status = await readLspDaemonStatus(paths);
  console.log(JSON.stringify({ socket: paths.socketPath, ...status }));
}
var failed = (error) => {
  console.error(`lsp-daemon: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
};
if (process.argv.includes("--status")) {
  printStatus().then(() => process.exit(0), failed);
} else {
  runDaemon().catch(failed);
}
