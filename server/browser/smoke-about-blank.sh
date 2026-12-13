#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-or-later
set -euo pipefail
[[ $# == 1 && "$1" == --confirm-about-blank-only ]] || {
  printf '%s\n' 'Usage: smoke-about-blank.sh --confirm-about-blank-only (local CDP 127.0.0.1:9222)' >&2
  exit 2
}
python3 - <<'PY'
import json, re, urllib.request
base = 'http://127.0.0.1:9222'
# No redirects/proxies: this smoke check must never leave the local endpoint.
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
target_id = None
try:
    request = urllib.request.Request(base + '/json/new?about%3Ablank', method='PUT')
    with opener.open(request, timeout=5) as response:
        target = json.load(response)
    target_id = target.get('id')
    if not isinstance(target_id, str) or not re.fullmatch(r'[A-Za-z0-9_-]+', target_id):
        raise ValueError('invalid target id')
    if target.get('url') != 'about:blank':
        raise ValueError('new target was not about:blank')
    print('about:blank target created; closing only the owned target.')
except Exception:
    raise SystemExit('Local about:blank smoke failed; no target data or account information emitted.')
finally:
    if isinstance(target_id, str) and re.fullmatch(r'[A-Za-z0-9_-]+', target_id):
        try:
            with opener.open(base + '/json/close/' + target_id, timeout=5):
                pass
        except Exception:
            raise SystemExit('Owned smoke target could not be closed; operator cleanup required.')
PY
