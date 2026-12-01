use strict;
use warnings;
use Test::More;
use lib 'lib';
use Orchize::Retry qw(retry_delay);

is(retry_delay(0, 100), 100, 'first attempt uses the base delay');
is(retry_delay(1, 100), 200, 'second attempt doubles the delay');
is(retry_delay(4, 100), 1600, 'later attempts grow exponentially');
is(retry_delay(2, 25), 100, 'respects a custom base delay');

done_testing;
