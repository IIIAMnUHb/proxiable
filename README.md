# Proxiable — прокси из Android-телефонов

**Proxiable** превращает Android-смартфоны в прокси-серверы с мобильным или Wi‑Fi IP.
На сервере работает веб-панель, где вы создаёте инстанс под каждый телефон и получаете
готовые SOCKS5/HTTP-прокси, а телефон с приложением Proxiable работает как «выходной узел».

[Скачать APK](https://github.com/IIIAMnUHb/proxiable/releases/latest) · [English below](#english)

```
 клиент ──SOCKS5/HTTP──▶ сервер Proxiable :20000 ──TLS-туннель──▶ телефон ──мобильный интернет──▶ сайт
                         (веб-панель :8080)      (:7000)
```

Телефону **не нужен белый IP**: он сам подключается к серверу, поэтому работает за NAT
оператора (CGNAT).

## Возможности

* **Веб-панель** (RU/EN): список телефонов, онлайн-статус, сеть и оператор, сигнал,
  батарея, IP, пинг, активные соединения, скорость и трафик в реальном времени.
* Создание инстанса → **код подключения + QR-код**. Код — это base64 от
  `host:port|ключ|отпечаток-сертификата`.
* На каждый телефон — **свой порт**, который одновременно понимает **SOCKS5 и HTTP/HTTPS (CONNECT)**,
  с логином/паролем и опциональным белым списком IP клиентов. DNS резолвится на телефоне.
* **Режимы сети на телефоне**: только мобильный интернет (работает даже при включённом Wi‑Fi),
  только Wi‑Fi, автоматически. Режим можно менять и из панели — он сразу применяется на телефоне.
* Удалённые команды: переподключить, разорвать соединение, перевыпустить ключ, сбросить трафик.
* Туннель шифруется TLS с **пиннингом сертификата** (самоподписанный сертификат создаётся
  автоматически, отпечаток зашит в код подключения — подменить сервер нельзя).
* Мультиплексирование всех соединений в одном туннеле с контролем потока для каждого
  соединения ([описание протокола](docs/PROTOCOL.md)).
* **Android-приложение** (RU/EN): foreground-сервис, wake lock, запрос на отключение
  оптимизации батареи, ссылки на настройки автозапуска Xiaomi/Huawei/Oppo/Vivo/Samsung,
  автозапуск после перезагрузки, автоматическое переподключение при смене или пропаже сети,
  сканирование QR-кода.

## Сервер

Нужен Node.js ≥ 18 и открытые порты: **7000** (туннель для телефонов), **8080** (панель)
и диапазон **20000+** (по порту на телефон).

```bash
cd server
npm ci --omit=dev
node src/index.js
```

При первом запуске в консоль выводится сгенерированный пароль администратора
(или задайте его сами через `PROXIABLE_ADMIN_PASSWORD`). Откройте `http://<ip-сервера>:8080`.

> Если панель открыта по адресу, недоступному телефонам (например, через SSH-туннель
> на `localhost`), укажите публичный IP/домен в **Настройки → Публичный адрес для телефонов**.

### Параметры

| Флаг | Переменная окружения | По умолчанию |
|------|----------------------|--------------|
| `--data DIR` | `PROXIABLE_DATA` | `./data` |
| `--panel-host`, `--panel-port` | `PROXIABLE_PANEL_HOST`, `PROXIABLE_PANEL_PORT` | `0.0.0.0`, `8080` |
| `--panel-tls 1` | `PROXIABLE_PANEL_TLS` | выкл. (HTTPS-панель на самоподписанном сертификате) |
| `--tunnel-host`, `--tunnel-port` | `PROXIABLE_TUNNEL_HOST`, `PROXIABLE_TUNNEL_PORT` | `0.0.0.0`, `7000` |
| `--tunnel-public-port` | `PROXIABLE_TUNNEL_PUBLIC_PORT` | = порт туннеля (если сервер за пробросом портов) |
| `--proxy-host` | `PROXIABLE_PROXY_HOST` | `0.0.0.0` |
| `--proxy-port-start` | `PROXIABLE_PROXY_PORT_START` | `20000` |
| `--admin-password` | `PROXIABLE_ADMIN_PASSWORD` | генерируется |
| `--reset-password` | — | задать новый случайный пароль и выйти |

Все данные (устройства, хэш пароля, TLS-сертификат) хранятся в `data/`.
**Не удаляйте `tunnel-cert.pem`/`tunnel-key.pem`** — иначе все телефоны придётся настраивать заново.

### Docker

```bash
cd deploy
docker compose up -d --build
```

### systemd

```bash
sudo useradd -r -s /usr/sbin/nologin proxiable
sudo mkdir -p /opt/proxiable && sudo cp -r server /opt/proxiable/
cd /opt/proxiable/server && sudo npm ci --omit=dev
sudo cp deploy/proxiable.service /etc/systemd/system/
sudo systemctl enable --now proxiable
journalctl -u proxiable | grep "Admin password"
```

Панель по умолчанию работает по HTTP. Для доступа из интернета поставьте её за
reverse proxy с HTTPS (nginx/Caddy) или включите `--panel-tls 1`.

### Тесты

```bash
cd server && npm test
```

Тест поднимает сервер, эмулятор телефона (`tools/fake-phone.js` — эталонная реализация
клиентской части протокола на Node.js) и прогоняет через SOCKS5/HTTP параллельные
загрузки и отдачу с проверкой SHA-256.

## Android-приложение

Минимум Android 7.0 (API 24). Готовый APK и архив сервера — на странице
[Releases](https://github.com/IIIAMnUHb/proxiable/releases/latest).

1. В панели нажмите **«Добавить телефон»** → откроется QR-код и код подключения.
2. В приложении нажмите **«QR-код»** или вставьте код.
3. Разрешите уведомления и **отключите оптимизацию батареи** (приложение само предложит).
   На Xiaomi/Huawei/Oppo/Vivo дополнительно нажмите **«Настройки приложения»** и разрешите
   автозапуск и работу в фоне без ограничений.
4. Выберите сеть и нажмите **«Запустить»**.

> Разрешение VPN **не требуется**: приложение не перехватывает трафик телефона, а само
> открывает исходящие соединения по командам сервера, привязывая их к выбранной сети
> (Android `Network.bindSocket`). Поэтому режим «только мобильный интернет» работает,
> даже когда телефон подключён к Wi‑Fi, а обычные приложения на телефоне продолжают
> пользоваться Wi‑Fi.

### Сборка

Нужны JDK 17 и Android SDK (platform 35).

```bash
cd android
echo "sdk.dir=/путь/к/Android/Sdk" > local.properties
./gradlew assembleRelease     # app/build/outputs/apk/release/app-release.apk
```

Для подписи своим ключом создайте `android/keystore.properties`:

```properties
storeFile=proxiable.jks
storePassword=...
keyAlias=proxiable
keyPassword=...
```

Без него release-сборка подписывается debug-ключом.

Релизы собирает GitHub Actions при пуше тега `v*` (`.github/workflows/release.yml`).
Нужны секреты репозитория `ANDROID_KEYSTORE_BASE64` (keystore в base64) и
`ANDROID_KEYSTORE_PASSWORD`.

## Ограничения

* Только TCP (SOCKS5 `CONNECT`, HTTP, HTTPS через `CONNECT`). UDP (SOCKS5 `UDP ASSOCIATE`) пока не поддерживается.
* Смена IP мобильного интернета (переключение режима полёта) без root на Android невозможна
  программно; кнопка «Переподключить» только пересоздаёт туннель.

## Ответственность

Используйте только на своих устройствах и в рамках закона и условий вашего оператора связи.

---

<a name="english"></a>
# English

**Proxiable** turns Android phones into mobile/Wi‑Fi proxies. A Node.js server provides a
web panel (RU/EN) where you create an instance per phone and get a connection code + QR.
The Android app (RU/EN) connects out to the server over TLS (certificate pinned via the code),
so phones work behind carrier NAT. Each phone gets its own port that speaks **SOCKS5 and
HTTP/HTTPS** with login/password; DNS is resolved on the phone. The app can route traffic
via **mobile data only** (even while Wi‑Fi is on), **Wi‑Fi only**, or **automatic**; the mode
can also be switched remotely from the panel.

* Server: `cd server && npm ci --omit=dev && node src/index.js` (ports 8080 panel, 7000 tunnel, 20000+ proxies). The admin password is printed on first start.
* App: build with `cd android && ./gradlew assembleRelease`, scan the QR code, grant notifications, disable battery optimization, press **Start**.
* Protocol: [docs/PROTOCOL.md](docs/PROTOCOL.md). Tests: `cd server && npm test`.

License: MIT.
