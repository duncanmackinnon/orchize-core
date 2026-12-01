use strict;
use warnings;
use Test::More;
use lib 'lib';
use Orchize::Clamp qw(clamp);

is(clamp(-4, 0, 10), 0, 'values below the range use the minimum');
is(clamp(14, 0, 10), 10, 'values above the range use the maximum');
is(clamp(6, 0, 10), 6, 'values inside the range are unchanged');
is(clamp(0, 0, 10), 0, 'minimum is inclusive');
is(clamp(10, 0, 10), 10, 'maximum is inclusive');

done_testing;
