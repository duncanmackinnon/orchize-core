use strict;
use warnings;
use Test::More;
use lib 'lib';
use Orchize::Unique qw(unique);

is_deeply(
    [unique(qw(mid cheap frontier cheap mid))],
    [qw(mid cheap frontier)],
    'keeps first-seen order'
);
is_deeply([unique(3, 1, 3, 2, 1)], [3, 1, 2], 'works for numeric values');
is_deeply([unique()], [], 'handles an empty list');
is_deeply([unique('0', '', '0', '')], ['0', ''], 'keeps false-like values');

done_testing;
