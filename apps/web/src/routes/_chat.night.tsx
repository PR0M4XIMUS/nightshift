import { createFileRoute } from "@tanstack/react-router";

import { NightshiftPage } from "../components/nightshift/NightshiftPage";

export const Route = createFileRoute("/_chat/night")({
  component: NightshiftPage,
});
