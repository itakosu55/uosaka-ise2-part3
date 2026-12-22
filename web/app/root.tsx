import {
  isRouteErrorResponse,
  Links,
  Meta,
  Outlet,
  Scripts,
  ScrollRestoration,
} from "react-router";

import type { Route } from "./+types/root";
import "./app.css";

export function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="ja">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <Meta />
        <Links />
      </head>
      <body className="min-h-dvh bg-slate-50 text-slate-900 antialiased">
        {children}
        <ScrollRestoration />
        <Scripts />
      </body>
    </html>
  );
}

export default function App() {
  return <Outlet />;
}

export function ErrorBoundary({ error }: Route.ErrorBoundaryProps) {
  let heading = "エラー";
  let details = "予期しないエラーが発生しました。";

  if (isRouteErrorResponse(error)) {
    heading = `${error.status}`;
    if (error.status === 401) {
      details = "トークンが一致しません。URL の ?token= を確認してください。";
    } else if (error.status === 404) {
      details = "ページが見つかりませんでした。";
    } else if (error.status === 503) {
      details = "サーバーの ROOM_TOKEN が設定されていません。";
    } else if (typeof error.data === "string" && error.data.length > 0) {
      details = error.data;
    } else {
      details = error.statusText || details;
    }
  } else if (import.meta.env.DEV && error instanceof Error) {
    details = error.message;
  }

  return (
    <main className="mx-auto max-w-2xl p-6">
      <h1 className="text-2xl font-bold text-slate-900">{heading}</h1>
      <p className="mt-2 text-sm text-slate-700">{details}</p>
    </main>
  );
}
