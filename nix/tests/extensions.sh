set -euo pipefail

manager=$1
root=$(mktemp -d)
trap 'rm -rf -- "$root"' EXIT
directory="$root/extensions"
manifest="$directory/.nix-managed-extensions"

manage() {
    bash "$manager" "$directory" "$@"
}

refuse() {
    if manage "$@"; then
        echo "Expected extension reconciliation to fail" >&2
        exit 1
    fi
}

printf 'declared v1\n' > "$root/v1.ts"
printf 'declared v2\n' > "$root/v2.ts"
mkdir "$directory"
printf 'owner edit\n' > "$directory/owner.ts"
cp "$directory/owner.ts" "$root/owner-saved.ts"
ln -s "$root/owner-saved.ts" "$directory/owner-link.ts"
mkdir "$directory/owner-assets"
printf 'asset\n' > "$directory/owner-assets/data"
ln -s "$root/owner-assets-missing" "$directory/node_modules"

# An empty initial declaration must not adopt existing files.
manage
test ! -s "$manifest"

manage "$root/v1.ts" 'declared file.ts'
cmp "$directory/declared file.ts" "$root/v1.ts"
test "$(< "$manifest")" = 'declared file.ts'

printf 'live edit\n' > "$directory/declared file.ts"
manage "$root/v2.ts" 'declared file.ts'
cmp "$directory/declared file.ts" "$root/v2.ts"
cmp "$directory/owner.ts" "$root/owner-saved.ts"

# Check every collision before resetting any managed file or changing the manifest.
printf 'live edit\n' > "$directory/declared file.ts"
cp "$directory/declared file.ts" "$root/live-saved.ts"
cp "$manifest" "$root/manifest-saved"
refuse "$root/v1.ts" 'declared file.ts' "$root/v1.ts" owner.ts
refuse "$root/v1.ts" owner-link.ts
ln -s "$root/missing.ts" "$directory/dangling.ts"
refuse "$root/v1.ts" dangling.ts
cmp "$directory/declared file.ts" "$root/live-saved.ts"
cmp "$manifest" "$root/manifest-saved"
cmp "$directory/owner.ts" "$root/owner-saved.ts"
test -L "$directory/dangling.ts"

manage "$root/v2.ts" replacement.ts
test ! -e "$directory/declared file.ts"
cmp "$directory/replacement.ts" "$root/v2.ts"
test "$(< "$manifest")" = replacement.ts

# Managed file symlinks are unlinked, never followed during installation or removal.
rm "$directory/replacement.ts"
ln -s "$root/owner-saved.ts" "$directory/replacement.ts"
manage "$root/v1.ts" replacement.ts
test ! -L "$directory/replacement.ts"
cmp "$directory/replacement.ts" "$root/v1.ts"
cmp "$directory/owner.ts" "$root/owner-saved.ts"
rm "$directory/replacement.ts"
ln -s "$root/owner-saved.ts" "$directory/replacement.ts"
manage
test ! -L "$directory/replacement.ts"
test ! -s "$manifest"
cmp "$directory/owner.ts" "$root/owner-saved.ts"

# Another start with no declarations must leave the manifest empty.
manage
test ! -s "$manifest"

# Do not recursively delete a directory even when its name is in the manifest.
printf 'blocked.ts\n' > "$manifest"
mkdir "$directory/blocked.ts"
printf 'keep\n' > "$directory/blocked.ts/data"
refuse
test -f "$directory/blocked.ts/data"

# Corrupt manifests must not allow cleanup outside the extensions directory.
printf '../owner-saved.ts\n' > "$manifest"
refuse
test -f "$root/owner-saved.ts"
printf '\n' > "$manifest"
refuse
: > "$manifest"
refuse "$root/v1.ts" $'bad\nname.ts'
refuse "$root/v1.ts" $'bad\rname.ts'

# Neither the manifest nor the directory may redirect management to another path.
rm "$manifest"
ln -s "$root/owner-saved.ts" "$manifest"
refuse
test -f "$root/owner-saved.ts"
mv "$directory" "$root/real-extensions"
ln -s "$root/real-extensions" "$directory"
refuse

# Owner files and links survive every start, replacement and refusal.
cmp "$root/real-extensions/owner.ts" "$root/owner-saved.ts"
test -L "$root/real-extensions/owner-link.ts"
test -L "$root/real-extensions/node_modules"
test -f "$root/real-extensions/owner-assets/data"
