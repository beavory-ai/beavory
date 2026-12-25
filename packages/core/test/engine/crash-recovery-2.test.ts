import { describe } from "vitest";
import { recoversAtAnyPoint } from "./crash-matrix.js";

describe("a process lost at any point recovers", () => recoversAtAnyPoint(2));
