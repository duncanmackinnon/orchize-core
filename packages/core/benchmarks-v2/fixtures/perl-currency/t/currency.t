use strict;
use warnings;
use Test::More;
use lib 'lib';
use Orchize::Currency qw(parse_currency);

is(parse_currency('$1,234.50'), 1234.50, 'parses dollars with separators');
is(parse_currency('CAD 19.95'), 19.95, 'ignores a currency code');
is(parse_currency('-42.75'), -42.75, 'keeps an explicit negative sign');
is(parse_currency('(45.20)'), -45.20, 'supports accounting negatives');
is(parse_currency(''), 0, 'empty input returns zero');

done_testing;
