# Clúster de Alta Disponibilidad con Docker, Nginx, MongoDB y RAID 1

Documentación técnica general del proyecto de infraestructura en clúster distribuido sobre **3 servidores Ubuntu Server** (virtualizados en VirtualBox en 3 equipos físicos distintos), implementando balanceo de carga, persistencia compartida, aislamiento de red, respaldos automatizados y redundancia de almacenamiento a nivel de disco mediante **RAID 1**.

## 1. Arquitectura General del Clúster

El clúster está compuesto por tres nodos interconectados mediante una red interna dedicada (`10.10.10.0/24`) y acceso a internet/administración mediante red puente (`192.168.1.x` por DHCP).

| Nodo | Hostname | Usuario | IP Interna (Estática) | IP Puente (DHCP) | Servicios Desplegados |
| ----- | ----- | ----- | ----- | ----- | ----- |
| **Servidor 1** | `node1` | `vboxuser` | `10.10.10.11/24` | `192.168.1.x` | Nginx (Balanceador), MongoDB 7, Script de Backups (`systemd`) |
| **Servidor 2** | `node2` | `wuakypandy` | `10.10.10.12/24` | `192.168.1.x` | Aplicación Web de Notas (Node.js / Express) |
| **Servidor 3** | `node3` | `saycronos` | `10.10.10.13/24` | `192.168.1.x` | Aplicación Web de Notas (Node.js / Express), **RAID 1 (`/dev/md0`)** y Repositorio de Backups |

### Flujo de Tráfico y Datos

1. Los clientes acceden al servicio web a través del puerto `80` de **node1** (Nginx).
2. **Nginx** distribuye las peticiones en modo *Round-Robin* hacia **node2** (`10.10.10.12:3000`) y **node3** (`10.10.10.13:3000`) por la red interna.
3. Ambos nodos de aplicación leen y escriben en la base de datos compartida **MongoDB** ubicada en **node1** (`10.10.10.11:27017`), accesible únicamente desde la red interna.
4. De forma automatizada mediante `systemd`, **node1** genera un respaldo comprimido de MongoDB y lo transfiere por `rsync`/SSH hacia el arreglo **RAID 1 (`/srv/respaldos/mongodb/`)** en **node3**.

## 2. Configuración Base y de Red (Los 3 Servidores)

### 2.1. Configuración de VirtualBox

En los tres equipos físicos, cada máquina virtual cuenta con dos interfaces de red:

* **Adaptador 1 (`enp0s3`):** Adaptador puente (*Bridged Adapter*) — Salida a internet y acceso administrativo por DHCP.
* **Adaptador 2 (`enp0s8`):** Adaptador puente (*Bridged Adapter*) con **Modo Promiscuo: Permitir todo** — Tráfico interno del clúster con IP estática en la subred `10.10.10.0/24`.

### 2.2. Nombres de Host (*Hostnames*)

```bash
# En node1
sudo hostnamectl set-hostname node1

# En node2
sudo hostnamectl set-hostname node2

# En node3
sudo hostnamectl set-hostname node3
```

### 2.3. Configuración de Netplan (`/etc/netplan/*.yaml`)

En cada servidor se configuró `enp0s3` por DHCP y `enp0s8` con su respectiva IP estática sin puerta de enlace:

```yaml
network:
  version: 2
  ethernets:
    enp0s3:
      dhcp4: true
    enp0s8:
      dhcp4: false
      addresses:
        - 10.10.10.11/24 # Cambiar a .12/24 en node2 y .13/24 en node3
```

Aplicación de cambios en los 3 nodos:

```bash
sudo netplan apply
```

### 2.4. Resolución de Nombres (`/etc/hosts`)

Agregado en los **3 servidores**:

```text
10.10.10.11 node1
10.10.10.12 node2
10.10.10.13 node3
```

### 2.5. Acceso SSH sin Contraseña (desde `node1`)

Se generó un par de llaves Ed25519 en `node1` y se copió la llave pública hacia `node2` y `node3`:

```bash
ssh-keygen -t ed25519 -N "" -f ~/.ssh/id_ed25519
ssh-copy-id wuakypandy@node2
ssh-copy-id saycronos@node3
```

### 2.6. Instalación de Docker Engine y Verificación AVX (Los 3 Servidores)

En los tres nodos se instaló Docker desde el repositorio oficial y se agregó el usuario actual al grupo `docker`:

```bash
sudo apt update
sudo apt install -y ca-certificates curl
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
sudo chmod a+r /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" | sudo tee /etc/apt/sources.list.d/docker.list > /dev/null
sudo apt update
sudo apt install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
sudo usermod -aG docker $USER
```

Se verificó el soporte de instrucciones **AVX** en el procesador (`grep -o -m1 avx /proc/cpuinfo`), confirmando compatibilidad para desplegar `mongo:7`.

## 3. Configuración del Servidor 1 (`node1` - Balanceador y Base de Datos)

Directorio de trabajo: `~/laboratorio-cluster/node1/`

### 3.1. Variables de Entorno (`.env`)

*(Archivo excluido de control de versiones por seguridad; ver `node1/.envexample`)*

```env
MONGO_USER=admin_notas
MONGO_PASS=<CONTRASEÑA_SEGURA>
MONGO_DB=notas_db
```

### 3.2. Balanceador de Carga (`nginx.conf`)

```nginx
events {}

http {
    upstream backend_notas {
        server 10.10.10.12:3000;
        server 10.10.10.13:3000;
    }

    server {
        listen 80;
        listen [::]:80;

        location / {
            proxy_pass http://backend_notas;
            proxy_set_header Host $host;
            proxy_set_header X-Real-IP $remote_addr;
        }
    }
}
```

### 3.3. Orquestación (`docker-compose.yml`)

```yaml
services:
  mongodb:
    image: mongo:7
    container_name: mongodb
    restart: unless-stopped
    ports:
      - "10.10.10.11:27017:27017"
    environment:
      MONGO_INITDB_ROOT_USERNAME: ${MONGO_USER}
      MONGO_INITDB_ROOT_PASSWORD: ${MONGO_PASS}
    volumes:
      - mongo_data:/data/db
    healthcheck:
      test: ["CMD", "mongosh", "--quiet", "--eval", "db.adminCommand('ping').ok"]
      interval: 10s
      timeout: 5s
      retries: 5

  nginx:
    image: nginx:alpine
    container_name: nginx_lb
    restart: unless-stopped
    ports:
      - "80:80"
    volumes:
      - ./nginx.conf:/etc/nginx/nginx.conf:ro
    healthcheck:
      test: ["CMD", "wget", "-qO-", "http://localhost/health"]
      interval: 10s
      timeout: 5s
      retries: 3

volumes:
  mongo_data:
```

## 4. Configuración de los Servidores 2 y 3 (`node2` y `node3` - Aplicación Web)

Estructura de directorios en ambos nodos:

* Código fuente y Dockerfile: `~/laboratorio-cluster/app/`
* Despliegue Compose y entorno: `~/laboratorio-cluster/node-app/`

### 4.1. Dependencias (`app/package.json`)

```json
{
  "name": "app-notas-cluster",
  "version": "1.0.0",
  "main": "server.js",
  "dependencies": {
    "express": "^4.18.2",
    "mongodb": "^6.3.0"
  }
}
```

### 4.2. Imagen Docker (`app/Dockerfile`)

```dockerfile
FROM node:20-alpine
WORKDIR /usr/src/app
COPY package.json ./
RUN npm install --omit=dev
COPY server.js ./
USER node
EXPOSE 3000
CMD ["node", "server.js"]
```

### 4.3. Código de la Aplicación (`app/server.js`)

Expone interfaz web (`/`), API REST (`GET /api/notas`, `POST /notas`) y verificación de salud (`GET /health`) comprobando la conexión activa con MongoDB, identificando en cada respuesta qué nodo procesó la solicitud mediante `NODE_NAME`.

### 4.4. Variables de Entorno (`node-app/.env`)

* **En `node2`:**

```env
NODE_NAME=node2
NODE_IP=10.10.10.12
MONGO_URI=mongodb://admin_notas:<CONTRASEÑA_SEGURA>@10.10.10.11:27017/notas_db?authSource=admin
```

* **En `node3`:**

```env
NODE_NAME=node3
NODE_IP=10.10.10.13
MONGO_URI=mongodb://admin_notas:<CONTRASEÑA_SEGURA>@10.10.10.11:27017/notas_db?authSource=admin
```

### 4.5. Orquestación (`node-app/docker-compose.yml`)

Idéntico en `node2` y `node3` (vincula el puerto `3000` únicamente a la interfaz interna `${NODE_IP}`):

```yaml
services:
  app:
    build: ../app
    container_name: notas_app
    restart: unless-stopped
    ports:
      - "${NODE_IP}:3000:3000"
    environment:
      NODE_NAME: ${NODE_NAME}
      MONGO_URI: ${MONGO_URI}
    healthcheck:
      test: ["CMD", "wget", "-qO-", "http://127.0.0.1:3000/health"]
      interval: 10s
      timeout: 5s
      retries: 3
```

## 5. Redundancia de Almacenamiento: Configuración de RAID 1 en `node3`

Para proteger los respaldos de la base de datos frente a fallos físicos de disco, se implementó un arreglo **RAID 1 (espejo)** por software con `mdadm` en **node3** utilizando dos discos virtuales adicionales de 5 GB (`/dev/sdb` y `/dev/sdc`).

### 5.1. Creación del Arreglo RAID 1 (`/dev/md0`)

```bash
sudo apt update && sudo apt install -y mdadm
sudo mdadm --create --verbose /dev/md0 --level=1 --raid-devices=2 /dev/sdb /dev/sdc
```
*(Se habilitó write-intent bitmap y metadatos versión 1.2).*

### 5.2. Formateo y Montaje en `/srv/respaldos`

```bash
sudo mkfs.ext4 /dev/md0
sudo mkdir -p /srv/respaldos
sudo mount /dev/md0 /srv/respaldos
sudo mkdir -p /srv/respaldos/mongodb
sudo chown -R saycronos:saycronos /srv/respaldos/mongodb
```

### 5.3. Persistencia ante Reinicios (`mdadm.conf` y `/etc/fstab`)

Se registró la definición del arreglo en `mdadm.conf`, se actualizó el `initramfs` y se agregó el montaje automático por UUID en `/etc/fstab` con la opción `nofail`:

```bash
sudo mdadm --detail --scan | sudo tee -a /etc/mdadm/mdadm.conf
sudo update-initramfs -u
echo "UUID=$(sudo blkid -s UUID -o value /dev/md0) /srv/respaldos ext4 defaults,nofail 0 2" | sudo tee -a /etc/fstab
sudo mount -a
```

### 5.4. Verificación del RAID 1

```bash
cat /proc/mdstat
df -h /srv/respaldos
lsblk /dev/sdb /dev/sdc
```
*Estado verificado:* `md0 : active raid1 sdc[1] sdb[0] [2/2] [UU]`, montado en `/srv/respaldos` con `4.9G` disponibles.

## 6. Sistema de Respaldos Automáticos hacia el RAID 1 (Backups)

Se implementó un esquema de respaldos automatizados de la base de datos `notas_db` desde **node1** hacia el arreglo **RAID 1** montado en **node3** (`/srv/respaldos/mongodb/`), conservando las últimas 7 copias.

### 6.1. Script de Respaldo en `node1` (`/usr/local/sbin/backup-mongo.sh`)

Ejecuta `mongodump --gzip` dentro del contenedor `mongodb`, extrae el archivo `.gz`, lo transfiere al RAID 1 de `node3` mediante `rsync` sobre SSH (usando la llave `/home/vboxuser/.ssh/id_ed25519`) y aplica rotación conservando únicamente los 7 respaldos más recientes.

Permisos aplicados: `sudo chmod 750 /usr/local/sbin/backup-mongo.sh`.

### 6.2. Automatización con `systemd` en `node1`

Se verificó la zona horaria del servidor (`sudo timedatectl set-timezone America/Bogota`) y se crearon las unidades de `systemd`:

* **Servicio (`/etc/systemd/system/backup-mongo.service`):** `Type=oneshot`, `After=docker.service`, `ExecStart=/usr/local/sbin/backup-mongo.sh`.
* **Temporizador (`/etc/systemd/system/backup-mongo.timer`):** Configurado con `Persistent=true` y programación mediante `OnCalendar` (diaria a las `02:00:00` o fecha/hora específica para pruebas de sustentación).

Activación y verificación:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now backup-mongo.timer
systemctl list-timers backup-mongo.timer --no-pager
```

### 6.3. Procedimiento de Restauración

```bash
scp saycronos@node3:/srv/respaldos/mongodb/<ARCHIVO_BACKUP>.gz /tmp/restore.gz
docker cp /tmp/restore.gz mongodb:/tmp/restore.gz
docker exec mongodb mongorestore \
  --username admin_notas \
  --password <CONTRASEÑA_SEGURA> \
  --authenticationDatabase admin \
  --drop --gzip --archive=/tmp/restore.gz
```

## 7. Operación y Pruebas de Verificación

### Levantar todos los servicios del clúster

```bash
# En node1
cd ~/laboratorio-cluster/node1 && docker compose up -d

# En node2 y node3 (o remotamente por SSH desde node1)
ssh wuakypandy@10.10.10.12 "cd ~/laboratorio-cluster/node-app && docker compose up -d"
ssh saycronos@10.10.10.13 "cd ~/laboratorio-cluster/node-app && docker compose up -d"
```

### Pruebas Validadas

1. **Estado saludable de contenedores:** `docker compose ps` muestra `mongodb`, `nginx_lb` y ambos `notas_app` en estado `(healthy)`.
2. **Balanceo de carga (Round-Robin):** Consultas consecutivas a `http://10.10.10.11/health` alternan entre `node2` y `node3`.
3. **Aislamiento de red:** MongoDB (`27017`) y las instancias de Node.js (`3000`) solo escuchan en la red interna `10.10.10.0/24`; únicamente Nginx (`80`) es accesible externamente.
4. **Tolerancia a fallos de aplicación:** Al detener `notas_app` en `node2` o `node3`, Nginx redirige automáticamente el tráfico al nodo activo sin interrumpir el servicio.
5. **Persistencia ante reinicios:** Tras reiniciar los nodos, los contenedores arrancan automáticamente (`restart: unless-stopped`), `mongo_data` conserva las notas y `/dev/md0` se monta automáticamente en `/srv/respaldos`.
6. **Respaldos sobre RAID 1:** Ejecución manual y programada de `backup-mongo.sh` guardando los archivos `.gz` dentro de `/dev/md0` en `node3`.
