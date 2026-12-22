import { type RouteConfig, index, route } from "@react-router/dev/routes";

export default [
  index("routes/home.tsx"),
  route("speaker", "routes/speaker.tsx"),
  route("field", "routes/field.tsx"),
  route("experiment.phyphox", "routes/experiment-phyphox.ts"),
  route("api/measurements", "routes/api-measurements.ts"),
] satisfies RouteConfig;
