# shellcheck shell=bash
#
# scripts/lib/log-redaction-remote.sh -- the one masking every log read an
# operator runs passes its lines through before they reach a terminal.
#
# Sourced, never run. It holds a function and nothing else, so it can be sent to
# a host on the stream ahead of a body, and sourced on the workstation too: a
# line read on the host and the same line read back from CloudWatch are masked
# by one rule.

# redact_tokens: the account token in a verify, password-reset or unsubscribe
# link replaced with [redacted], as the query value "t" or as a path segment,
# wherever the address appears (an access-log request line, an error log's
# `request: "..."`, a referrer). Logs never carry raw tokens, and a log written
# before the log format withheld them still holds some. The value of a search
# goes too ("q", the audit log's "member", the email log's
# "recipient"), percent-encoded or not: what somebody searched for is never
# logged, but nginx's error log writes the raw request.
redact_tokens() {
  sed -E -e 's#(/(verify|password/reset)/)[^/?[:space:]"]+#\1[redacted]#g' \
    -e 's#(([?&]|%(25)*(3[Ff]|26))(q|t|%(25)*7[14]|member|recipient)(=|%(25)*3[Dd]))[^&[:space:]"]+#\1[redacted]#g'
}
