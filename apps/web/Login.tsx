import type { ChangeEventHandler } from 'react';
import { CircleAlert, FileKey2, LoaderCircle } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Card, CardContent, CardDescription, CardHeader } from '@/components/ui/card';
import { FilePicker } from './FilePicker';

export function Login({
  onFile,
  error,
}: {
  onFile: ChangeEventHandler<HTMLInputElement>;
  error: string;
}) {
  const pairing = error === '正在配对…';
  return (
    <main id="login" className="grid min-h-dvh place-items-center bg-muted p-4 sm:p-8">
      <Card className="grid w-full max-w-md grid-cols-1 gap-0 rounded-3xl py-0 shadow-xl shadow-primary/5 md:max-w-4xl md:grid-cols-2">
        <div className="flex flex-col justify-between gap-10 bg-primary p-6 text-primary-foreground md:p-8">
          <div className="flex items-center gap-3 text-xl font-semibold tracking-tight">
            <img src="/icon.svg" className="size-9 rounded-xl ring-1 ring-white/40" alt="" />
            Agent Hub
          </div>
          <svg className="hidden w-full md:block" viewBox="0 0 450 330" aria-hidden="true">
            <defs>
              <pattern id="dots" width="20" height="20" patternUnits="userSpaceOnUse">
                <circle r="1" cx="2" cy="2" fill="#9ec7af" opacity=".35" />
              </pattern>
            </defs>
            <rect width="450" height="330" fill="url(#dots)" />
            <g stroke="#90c5ae" fill="#143e34" strokeWidth="2">
              <rect x="162" y="122" width="126" height="94" rx="14" />
              <path d="M183 146h84M183 170h84M183 194h84" />
              <path
                d="M81 124v22q0 23 23 23h58m126 0h61q21 0 21-21v-25M225 216v19"
                fill="none"
                strokeDasharray="4 5"
              />
              <rect x="36" y="52" width="94" height="65" rx="7" />
              <path d="M23 116h119l-9 8H32z" />
              <rect x="321" y="52" width="94" height="65" rx="7" />
              <path d="M309 116h119l-9 8h-101z" />
              <rect x="158" y="235" width="134" height="80" rx="8" />
              <path d="M158 254h134M196 254v61" />
            </g>
            <g stroke="#dcfb78" fill="none" strokeLinejoin="round" strokeWidth="3">
              <path d="m56 75 10 10-10 10m19 0h28m241-22h45m-45 11h32m-32 11h18" />
              <path d="M168 245h4m6 0h4m6 0h4M168 267h18m-18 11h13m-13 11h15M209 269h54m-54 11h35" />
            </g>
            <g fill="#dcfb78">
              <circle cx="114" cy="169" r="5" />
              <circle cx="344" cy="169" r="5" />
              <rect x="209" y="293" width="70" height="10" rx="3" />
              <circle cx="192" cy="146" r="4" />
              <circle cx="192" cy="170" r="4" />
              <circle cx="192" cy="194" r="4" />
            </g>
          </svg>
        </div>
        <div className="flex min-w-0 flex-col justify-center gap-7 px-6 py-9 sm:p-9 lg:p-12">
          <CardHeader className="gap-3 px-0">
            <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">连接你的设备</h1>
            <CardDescription className="leading-6">
              选择 Web 配对文件，向已授权的电脑派发任务、查看终端和传送文件。
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3 px-0">
            <FilePicker
              id="profile"
              accept=".json,application/json"
              onChange={onFile}
              variant="default"
              className="h-12 w-full text-base"
            >
              {pairing ? <LoaderCircle className="animate-spin" /> : <FileKey2 />}
              {pairing ? error : '选择配对文件'}
            </FilePicker>
            <p className="text-xs leading-5 text-pretty text-muted-foreground">
              默认文件为 <code>web.secret.json</code>。刷新页面后需重新选择。
            </p>
            {error && !pairing && (
              <Alert id="loginError" variant="destructive">
                <CircleAlert />
                <AlertDescription className="wrap-anywhere">{error}</AlertDescription>
              </Alert>
            )}
          </CardContent>
        </div>
      </Card>
    </main>
  );
}
