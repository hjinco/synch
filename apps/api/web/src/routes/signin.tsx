import { createFileRoute } from "@tanstack/react-router";
import { authRoute } from "../pages/auth-route";

export const Route = createFileRoute("/signin")(authRoute("signin"));
