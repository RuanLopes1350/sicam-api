# PostgreSQL 16 com PostGIS, em amd64 e em arm64.
# A imagem oficial postgis/postgis não tem versão para arm64 (servidores ARM, como a Oracle Cloud). Esta parte
# parte da imagem oficial do PostgreSQL e instala o PostGIS pelo repositório PGDG, que já vem configurado nela.
FROM postgres:16-bookworm
RUN apt-get update \
	&& apt-get install -y --no-install-recommends postgresql-16-postgis-3 postgresql-16-postgis-3-scripts \
	&& rm -rf /var/lib/apt/lists/*
