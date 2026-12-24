import { useRef, useState } from 'react';
import { ArrowRight, CircleAlert, Eye, EyeOff, KeyRound, LoaderCircle } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from '@/components/ui/input-group';
import { Label } from '@/components/ui/label';

type Props = { onLogin: (key: string, remember: boolean) => void; pending: boolean; error: string };

export function Login({ onLogin, pending, error }: Props) {
  const input = useRef<HTMLInputElement>(null);
  const [visible, setVisible] = useState(false);
  const [remember, setRemember] = useState(false);
  return (
    <main id="login" className="grid min-h-dvh place-items-center bg-muted/50 p-4 sm:p-8">
      <Card className="grid w-full max-w-md grid-cols-1 gap-0 py-0 md:max-w-3xl md:grid-cols-2">
        <div className="flex flex-col justify-between gap-8 p-6 pb-0 md:bg-muted md:p-8">
          <div className="flex items-center gap-2 text-lg font-semibold tracking-tight">
            <img src="/icon.svg" className="size-7" alt="" />
            Agent Hub
          </div>
          <svg className="hidden w-full md:block" viewBox="0 0 450 330" aria-hidden="true">
            <defs>
              <pattern id="dots" width="20" height="20" patternUnits="userSpaceOnUse">
                <circle r="1" cx="2" cy="2" className="fill-muted-foreground/30" />
              </pattern>
            </defs>
            <rect width="450" height="330" fill="url(#dots)" />
            <g className="fill-background stroke-muted-foreground" strokeWidth="2">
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
            <g stroke="currentColor" fill="none" strokeLinejoin="round" strokeWidth="3">
              <path d="m56 75 10 10-10 10m19 0h28m241-22h45m-45 11h32m-32 11h18" />
              <path d="M168 245h4m6 0h4m6 0h4M168 267h18m-18 11h13m-13 11h15M209 269h54m-54 11h35" />
            </g>
            <g fill="currentColor">
              <circle cx="114" cy="169" r="5" />
              <circle cx="344" cy="169" r="5" />
              <rect x="209" y="293" width="70" height="10" rx="3" />
              <circle cx="192" cy="146" r="4" />
              <circle cx="192" cy="170" r="4" />
              <circle cx="192" cy="194" r="4" />
            </g>
          </svg>
        </div>
        <CardContent className="min-w-0 self-center space-y-5 p-6 md:p-8">
          <h1 className="text-2xl font-semibold tracking-tight">连接你的设备</h1>
          <form
            className="space-y-4"
            autoComplete="off"
            onSubmit={(e) => {
              e.preventDefault();
              if (pending || !input.current) return;
              const key = input.current.value.trim();
              input.current.value = '';
              setVisible(false);
              onLogin(key, remember);
            }}
          >
            <div className="grid gap-2">
              <Label htmlFor="accessKey">账号 Key</Label>
              <InputGroup className="h-9">
                <InputGroupAddon>
                  <KeyRound aria-hidden="true" />
                </InputGroupAddon>
                <InputGroupInput
                  id="accessKey"
                  ref={input}
                  type={visible ? 'text' : 'password'}
                  placeholder="粘贴管理员签发的 Key"
                  autoComplete="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  maxLength={100}
                  required
                  disabled={pending}
                  aria-invalid={!!error}
                  aria-describedby={error ? 'loginError' : undefined}
                />
                <InputGroupAddon align="inline-end">
                  <InputGroupButton
                    size="icon-sm"
                    aria-label={visible ? '隐藏 Key' : '显示 Key'}
                    aria-pressed={visible}
                    disabled={pending}
                    onClick={() => setVisible(!visible)}
                  >
                    {visible ? <EyeOff /> : <Eye />}
                  </InputGroupButton>
                </InputGroupAddon>
              </InputGroup>
            </div>
            <div className="flex items-center gap-2">
              <Checkbox
                id="rememberMe"
                checked={remember}
                onCheckedChange={(checked) => setRemember(checked === true)}
                disabled={pending}
              />
              <Label htmlFor="rememberMe" className="cursor-pointer py-1">
                保持登录
              </Label>
            </div>
            <Button type="submit" id="loginButton" size="lg" disabled={pending} className="w-full">
              {pending ? (
                <>
                  正在验证
                  <LoaderCircle className="animate-spin" />
                </>
              ) : (
                <>
                  登录控制台
                  <ArrowRight />
                </>
              )}
            </Button>
          </form>
          {error && (
            <Alert id="loginError" variant="destructive">
              <CircleAlert />
              <AlertDescription className="wrap-anywhere">{error}</AlertDescription>
            </Alert>
          )}
        </CardContent>
      </Card>
    </main>
  );
}
