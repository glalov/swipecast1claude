#!/bin/bash
# Makes the crash alarm in Amazon. Run in CloudShell (us-east-2); safe to repeat.
#   bash setup.sh <email for the alarm> <server's instance id>
set -euo pipefail
MAIL=$1; ID=$2; R=us-east-2; export AWS_DEFAULT_REGION=$R AWS_PAGER=""
A=$(aws sts get-caller-identity --query Account --output text)
W=$(mktemp -d); cd $W
curl -fsS -o index.mjs https://raw.githubusercontent.com/glalov/swipecast1claude/standby/neon-cloudflare/standby/alarm/index.mjs
zip -q f.zip index.mjs

# The role may only write this program's own log.
aws iam get-role --role-name castslate-alarm >/dev/null 2>&1 || {
  aws iam create-role --role-name castslate-alarm --assume-role-policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]}' >/dev/null; sleep 12; }
aws logs create-log-group --log-group-name /aws/lambda/castslate-alarm 2>/dev/null || true
aws logs put-retention-policy --log-group-name /aws/lambda/castslate-alarm --retention-in-days 14
aws iam put-role-policy --role-name castslate-alarm --policy-name own-log --policy-document "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Action\":[\"logs:CreateLogStream\",\"logs:PutLogEvents\"],\"Resource\":\"arn:aws:logs:$R:$A:log-group:/aws/lambda/castslate-alarm:*\"}]}"

if aws lambda get-function --function-name castslate-alarm >/dev/null 2>&1; then aws lambda update-function-code --function-name castslate-alarm --zip-file fileb://f.zip >/dev/null
else aws lambda create-function --function-name castslate-alarm --runtime nodejs22.x --architectures arm64 --handler index.handler --timeout 50 --memory-size 256 --role arn:aws:iam::$A:role/castslate-alarm --zip-file fileb://f.zip >/dev/null; fi
aws lambda wait function-active-v2 --function-name castslate-alarm
aws lambda put-function-event-invoke-config --function-name castslate-alarm --maximum-retry-attempts 0 >/dev/null

aws events put-rule --name castslate-alarm-every-minute --schedule-expression 'rate(1 minute)' >/dev/null
aws lambda add-permission --function-name castslate-alarm --statement-id every-minute --action lambda:InvokeFunction --principal events.amazonaws.com --source-arn arn:aws:events:$R:$A:rule/castslate-alarm-every-minute >/dev/null 2>&1 || true
aws events put-targets --rule castslate-alarm-every-minute --targets "Id=1,Arn=arn:aws:lambda:$R:$A:function:castslate-alarm" >/dev/null

T=$(aws sns create-topic --name castslate-alarm --query TopicArn --output text)
aws sns set-topic-attributes --topic-arn $T --attribute-name DisplayName --attribute-value "CastSlate alarm"
[ "$(aws sns list-subscriptions-by-topic --topic-arn $T --query 'length(Subscriptions)')" != 0 ] || aws sns subscribe --topic-arn $T --protocol email --notification-endpoint "$MAIL" >/dev/null

# 2 bad minutes in a row = down. No runs at all also counts (the watcher itself stopped).
aws cloudwatch put-metric-alarm --alarm-name "CastSlate website check" \
  --alarm-description "State ALARM means CastSlate is DOWN (website, sign-in or database). State OK means it works again. If it is still down after 10 minutes, open Claude and say: CastSlate is down, check it." \
  --namespace AWS/Lambda --metric-name Errors --dimensions Name=FunctionName,Value=castslate-alarm --statistic Sum --period 60 \
  --evaluation-periods 3 --datapoints-to-alarm 2 --threshold 1 --comparison-operator GreaterThanOrEqualToThreshold \
  --treat-missing-data breaching --alarm-actions $T --ok-actions $T
# A frozen server is restarted by Amazon (nothing is deleted), with an email.
aws cloudwatch put-metric-alarm --alarm-name "CastSlate server frozen, restarting it" \
  --alarm-description "The Amazon server stopped answering for 3 minutes, so Amazon is restarting it. State OK means it answers again." \
  --namespace AWS/EC2 --metric-name StatusCheckFailed_Instance --dimensions Name=InstanceId,Value=$ID --statistic Maximum --period 60 \
  --evaluation-periods 3 --datapoints-to-alarm 3 --threshold 1 --comparison-operator GreaterThanOrEqualToThreshold \
  --treat-missing-data missing --alarm-actions arn:aws:automate:$R:ec2:reboot $T
echo "== try"; aws lambda invoke --function-name castslate-alarm out.json --query '[StatusCode,FunctionError]' --output text; cat out.json; echo
aws cloudwatch describe-alarms --query 'MetricAlarms[].[AlarmName,StateValue]' --output text; echo ALARM-SETUP-DONE
